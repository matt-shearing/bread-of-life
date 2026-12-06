import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Check, Copy, NotebookPen, Send, Sparkles, Trash2, Settings as SettingsIcon } from "lucide-react";
import { useUI } from "@/store/ui";
import { getChapter, verses } from "@/data/bible";
import { refLabel, toOsis } from "@/lib/osis";
import { addJournalEntry } from "@/db/repos";
import { PROVIDERS } from "@/ai/providers";
import type { ChatMessage } from "@/ai/client";
import { Button, Card, Textarea } from "@/components/ui";
import { showUndoToast } from "@/components/confirm";
import { cn } from "@/lib/cn";

const QUICK = [
  "Explain this chapter in plain language.",
  "What's the historical context here?",
  "How does this passage apply to my life?",
  "What are the key cross-references?",
];

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function textToHtml(text: string): string {
  return text
    .trim()
    .split(/\n{2,}/)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

async function buildSystem(ho: string, chapter: number): Promise<string> {
  const ch = await getChapter(ho, chapter);
  const ref = refLabel(ho, chapter);
  let passage = "";
  if (ch) passage = verses(ch).map((v) => `${v.n} ${v.text}`).join("\n");
  return [
    "You are a warm, faithful Bible study companion inside the “Bread of Life” app.",
    `The reader is currently in ${ref}. Here is the passage (Berean Standard Bible):`,
    "",
    passage,
    "",
    "Answer their questions about this passage and Scripture faithfully and concisely.",
    "Ground your answers in the text and cite verses by reference. Where Christian",
    "traditions differ, note it briefly and irenically. Never invent quotes or references.",
  ].join("\n");
}

export function CompanionPage() {
  const navigate = useNavigate();
  const { ho, chapter, ai, companionSeed, setCompanionSeed } = useUI();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [savedIds, setSavedIds] = useState<Record<number, string>>({});
  const scrollRef = useRef<HTMLDivElement>(null);
  const seedConsumed = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const meta = PROVIDERS[ai.provider];
  const configured = !meta.needsKey || ai.apiKey.trim().length > 0;

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [messages, loading]);

  // Cancel any in-flight stream and timers on unmount.
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Consume a seed question passed from the reader's "Ask" action (once).
  useEffect(() => {
    if (companionSeed && !seedConsumed.current) {
      seedConsumed.current = true;
      const q = companionSeed;
      setCompanionSeed(null);
      if (configured) send(q);
      else setInput(q);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companionSeed]);

  function clearChat() {
    abortRef.current?.abort();
    abortRef.current = null;
    setMessages([]);
    setSavedIds({});
    setCopiedIdx(null);
    setError(null);
    setLoading(false);
  }

  async function copyReply(index: number, content: string) {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedIdx(index);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedIdx(null), 2000);
    } catch {
      /* clipboard denied */
    }
  }

  async function saveReplyToJournal(index: number, content: string) {
    if (savedIds[index]) {
      navigate(`/journal?open=${savedIds[index]}`);
      return;
    }
    const prevUser = messages[index - 1]?.role === "user" ? messages[index - 1].content.trim() : "";
    const ref = refLabel(ho, chapter);
    const title = prevUser
      ? `${ref} — ${prevUser.length > 64 ? `${prevUser.slice(0, 64).trimEnd()}…` : prevUser}`
      : `Study note on ${ref}`;
    const body = prevUser
      ? `<blockquote><p>${escapeHtml(prevUser)}</p></blockquote>${textToHtml(content)}`
      : textToHtml(content);
    const id = await addJournalEntry({
      title,
      body,
      linkedOsis: [toOsis(ho, chapter)],
      tags: ["study"],
      source: "companion",
    });
    setSavedIds((prev) => ({ ...prev, [index]: id }));
    showUndoToast({ message: `Saved to journal (${ref})` });
  }

  async function send(text: string) {
    const q = text.trim();
    if (!q || loading) return;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setError(null);
    const next = [...messages, { role: "user" as const, content: q }];
    // add an empty assistant bubble we stream into
    setMessages([...next, { role: "assistant", content: "" }]);
    setInput("");
    setLoading(true);
    try {
      const system = await buildSystem(ho, chapter);
      if (ctrl.signal.aborted) return;
      // The provider client loads on the first question, not with the page.
      const { streamCompanion } = await import("@/ai/client");
      if (ctrl.signal.aborted) return;
      await streamCompanion(
        ai,
        system,
        next,
        (chunk) => {
          if (ctrl.signal.aborted) return;
          setMessages((m) => {
            const copy = m.slice();
            const last = copy[copy.length - 1];
            if (last?.role === "assistant") copy[copy.length - 1] = { ...last, content: last.content + chunk };
            return copy;
          });
        },
        ctrl.signal,
      );
    } catch (e) {
      if (ctrl.signal.aborted || (e instanceof Error && e.name === "AbortError")) return;
      setError(e instanceof Error ? e.message : String(e));
      // drop the empty assistant bubble on error
      setMessages((m) => (m[m.length - 1]?.role === "assistant" && !m[m.length - 1].content ? m.slice(0, -1) : m));
    } finally {
      if (abortRef.current === ctrl) {
        abortRef.current = null;
        setLoading(false);
      }
    }
  }

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-2 border-b border-border px-4 py-4 md:px-6">
        <Sparkles size={20} className="text-primary-700 dark:text-primary-400" />
        <div>
          <h1 className="font-serif text-xl font-bold">Study Companion</h1>
          <p className="text-xs text-muted-foreground">
            Grounded in <span className="font-medium text-foreground">{refLabel(ho, chapter)}</span> · {meta.label}
          </p>
        </div>
        {messages.length > 0 && (
          <Button variant="ghost" size="sm" className="ml-auto" onClick={clearChat}>
            <Trash2 size={15} /> Clear
          </Button>
        )}
      </header>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-5 md:px-6">
        <div className="mx-auto max-w-2xl space-y-4">
          {!configured ? (
            <Card className="p-6 text-center">
              <p className="mb-3 text-sm text-muted-foreground">
                Add your {meta.label} API key in Settings to use the study companion. Your key stays on
                this device.
              </p>
              <Button variant="outline" size="sm" onClick={() => navigate("/settings")}>
                <SettingsIcon size={15} /> Open Settings
              </Button>
            </Card>
          ) : messages.length === 0 ? (
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground">
                Ask anything about {refLabel(ho, chapter)} — or the Bible more broadly. Try:
              </p>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {QUICK.map((q) => (
                  <button
                    key={q}
                    onClick={() => send(q)}
                    className="rounded-lg border border-border p-3 text-left text-sm hover:border-primary/40 hover:bg-accent"
                  >
                    {q}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((m, i) => {
              if (m.role === "assistant" && m.content === "") return null;
              const isStreamingThis = loading && i === messages.length - 1;
              const savedId = savedIds[i];
              return (
                <div key={i} className={cn("flex flex-col", m.role === "user" ? "items-end" : "items-start")}>
                  <div
                    className={cn(
                      "max-w-[85%] whitespace-pre-wrap rounded-2xl px-4 py-2.5 text-sm leading-relaxed",
                      m.role === "user"
                        ? "bg-primary text-primary-foreground"
                        : "border border-border bg-card font-serif",
                    )}
                  >
                    {m.content}
                  </div>
                  {m.role === "assistant" && !isStreamingThis && (
                    <div className="mt-1 flex flex-wrap items-center gap-1 pl-1">
                      <button
                        type="button"
                        onClick={() => void copyReply(i, m.content)}
                        className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:px-3"
                      >
                        {copiedIdx === i ? <Check size={13} className="text-success" /> : <Copy size={13} />}
                        {copiedIdx === i ? "Copied" : "Copy"}
                      </button>
                      <button
                        type="button"
                        onClick={() => void saveReplyToJournal(i, m.content)}
                        className={cn(
                          "inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs transition-colors hover:bg-accent [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:px-3",
                          savedId
                            ? "font-medium text-primary-700 dark:text-primary-400"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {savedId ? <Check size={13} /> : <NotebookPen size={13} />}
                        {savedId ? "Saved — Open" : "Save to journal"}
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
          {loading && messages[messages.length - 1]?.content === "" && (
            <div className="text-sm text-muted-foreground">Thinking…</div>
          )}
          {error && (
            <Card className="border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">{error}</Card>
          )}
        </div>
      </div>

      <div className="border-t border-border px-4 py-4 md:px-6">
        <div className="mx-auto flex max-w-2xl items-end gap-2">
          <Textarea
            aria-label="Ask the study companion"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                send(input);
              }
            }}
            placeholder={configured ? `Ask about ${refLabel(ho, chapter)}…` : "Configure a provider in Settings first"}
            disabled={!configured || loading}
            rows={1}
            className="min-h-[44px] resize-none"
          />
          <Button onClick={() => send(input)} disabled={!configured || loading || !input.trim()} size="icon" className="h-11 w-11 shrink-0" aria-label="Send">
            <Send size={18} />
          </Button>
        </div>
      </div>
    </div>
  );
}
