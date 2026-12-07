package app.tauri.devicetts

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.speech.tts.Voice
import android.util.Log
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

private const val TAG = "DeviceTts"
private const val CACHE_DIR = "device-tts"
/** Rendered readings kept in the cache; a reading is about 7 MB of 24 kHz WAV. */
private const val KEEP_FILES = 4
private const val LEAD_SILENCE_SEC = 0.25
/** Cap WAV reads/writes so a corrupt or extreme file cannot OOM or overflow 32-bit RIFF sizes. */
private const val MAX_WAV_BYTES = 128L * 1024L * 1024L
private const val MAX_SILENCE_SEC = 30.0
private const val MAX_SILENCE_BYTES = 16L * 1024L * 1024L
/** How long `isAvailable` waits for an installed engine to start. */
private const val AVAILABILITY_TIMEOUT_SEC = 5L

@InvokeArg
class SegmentArg {
    var text: String? = null
    /** Silence after this segment, in seconds. */
    var pause: Double? = null
}

@InvokeArg
class SynthesizeArgs {
    /** Cache key chosen by the frontend (reading id + a hash of the text); the file name. */
    var key: String? = null
    var segments: List<SegmentArg>? = null
    /** BCP-47 language to prefer, e.g. "en-GB". */
    var lang: String? = null
    /** Speech rate, 1.0 = the engine's normal. */
    var rate: Double? = null
}

/** The PCM layout of a WAV written by the TTS engine. */
private data class WavFormat(val channels: Int, val sampleRate: Int, val bitsPerSample: Int) {
    val blockAlign: Long get() = channels.toLong() * bitsPerSample.toLong() / 8L
    val byteRate: Long get() = sampleRate.toLong() * blockAlign
}

private class WavData(val format: WavFormat, val bytes: ByteArray)

/** The engine did not say whether it started within the time allowed. */
private class EngineTimeout : IllegalStateException("The phone's voice took too long to start")

/** One utterance to synthesise and the silence after it. */
private class Piece(val text: String, val pause: Double)

/**
 * Renders a devotional with the phone's text-to-speech engine into one WAV file in the
 * app's cache, so the native audio queue can play it like any other file. See
 * `src/lib/deviceTts.ts` for the frontend side and `src-tauri/plugins/device-tts/src/lib.rs`.
 */
@TauriPlugin
class DeviceTtsPlugin(private val activity: Activity) : Plugin(activity) {
    private val appContext: Context = activity.applicationContext
    /** One reading at a time: the engine is a single, stateful voice. */
    private val worker = Executors.newSingleThreadExecutor()
    /**
     * `isAvailable` runs here, not on [worker], so a Listen button asking "can this phone read
     * aloud?" is not kept waiting (showing "loading") behind a whole reading being rendered.
     */
    private val probe = Executors.newSingleThreadExecutor()
    /** Guards starting the engine, which both threads may ask for first. */
    private val engineLock = Any()
    @Volatile
    private var tts: TextToSpeech? = null
    private val pending = ConcurrentHashMap<String, CountDownLatch>()
    private val failed = ConcurrentHashMap.newKeySet<String>()

    /**
     * `{ key, segments: [{ text, pause }], lang?, rate? }` →
     * `{ path, durationSec, voice, cached }`. Emits `progress` `{ key, done, total }` while
     * it works. Reuses the cached file when the key has been rendered before.
     */
    // Kotlin @Command names are camelCase; the JS command is `synthesize`.
    @Command
    fun synthesize(invoke: Invoke) {
        val args = invoke.parseArgs(SynthesizeArgs::class.java)
        val key = args.key?.replace(Regex("[^A-Za-z0-9._-]"), "_")
        val segments = args.segments.orEmpty().filter { !it.text.isNullOrBlank() }
        if (key.isNullOrEmpty() || segments.isEmpty()) {
            invoke.reject("key and segments are required")
            return
        }
        worker.execute {
            try {
                invoke.resolve(render(key, segments, args.lang ?: "en-GB", args.rate ?: 1.0))
            } catch (t: Throwable) {
                Log.w(TAG, "synthesize failed", t)
                invoke.reject(t.message ?: "Text-to-speech failed")
            }
        }
    }

    /**
     * `{}` → `{ available, engines }`: can this phone read aloud? Some phones ship no
     * text-to-speech engine at all (GrapheneOS, for one), and then Listen must not offer
     * the phone's voice. First a cheap look for any installed engine (no binding); when there
     * is one, start it and wait a few seconds for it to say it is ready.
     */
    // Kotlin @Command names are camelCase; the JS command is `is_available`.
    @Command
    fun isAvailable(invoke: Invoke) {
        val engines = runCatching {
            appContext.packageManager
                .queryIntentServices(Intent(TextToSpeech.Engine.INTENT_ACTION_TTS_SERVICE), 0)
                .mapNotNull { it.serviceInfo?.packageName }
                .distinct()
        }.getOrDefault(emptyList())
        if (engines.isEmpty()) {
            invoke.resolve(availability(false, engines))
            return
        }
        // Already started (a reading was rendered, or asked before): no need to wait.
        if (tts != null) {
            invoke.resolve(availability(true, engines))
            return
        }
        probe.execute {
            val ok = try {
                engine(AVAILABILITY_TIMEOUT_SEC)
                true
            } catch (_: EngineTimeout) {
                // Installed but slow to start (the first bind can be): offer it; a real
                // failure still shows when the reading is rendered.
                true
            } catch (t: Throwable) {
                Log.w(TAG, "no usable text-to-speech engine", t)
                false
            }
            invoke.resolve(availability(ok, engines))
        }
    }

    private fun availability(available: Boolean, engines: List<String>) = JSObject().apply {
        put("available", available)
        put("engines", org.json.JSONArray(engines))
    }

    /* ------------------------------------------------------------------------------ */

    private fun render(key: String, segments: List<SegmentArg>, lang: String, rate: Double): JSObject {
        val dir = File(appContext.cacheDir, CACHE_DIR).apply { mkdirs() }
        val out = File(dir, "$key.wav")
        if (out.isFile && out.length() > 44L) {
            val cachedWav = runCatching { readWav(out) }.getOrNull()
            if (cachedWav != null && cachedWav.bytes.isNotEmpty()) {
                out.setLastModified(System.currentTimeMillis())
                return result(out, durationOf(cachedWav), null, true)
            }
            // Corrupt or unreadable cached WAV — drop it and re-synthesize.
            out.delete()
        }

        val engine = engine()
        val voice = chooseVoice(engine, Locale.forLanguageTag(lang))
        engine.setSpeechRate(rate.toFloat())

        val parts = File(dir, "$key.parts").apply { deleteRecursively(); mkdirs() }
        try {
            // Long input is split to the engine's limit (segments are normally < 300 chars).
            val max = TextToSpeech.getMaxSpeechInputLength().coerceAtLeast(200)
            val pieces = segments.flatMap { seg ->
                val chunks = chunk(seg.text!!.trim(), max)
                chunks.mapIndexed { i, c -> Piece(c, if (i == chunks.lastIndex) seg.pause ?: 0.3 else 0.15) }
            }

            var format: WavFormat? = null
            val pcm = java.io.ByteArrayOutputStream()
            pieces.forEachIndexed { i, piece ->
                val file = File(parts, "$i.wav")
                synthesizeOne(engine, piece.text, file, "$key-$i")
                val wav = readWav(file)
                if (wav != null && wav.bytes.isNotEmpty()) {
                    if (format == null) {
                        format = wav.format
                        pcm.write(silence(wav.format, LEAD_SILENCE_SEC))
                    }
                    if (wav.format == format) {
                        pcm.write(trimSilence(wav))
                        pcm.write(silence(format!!, piece.pause))
                    }
                }
                file.delete()
                trigger("progress", JSObject().apply {
                    put("key", key)
                    put("done", i + 1)
                    put("total", pieces.size)
                })
            }
            val fmt = format ?: throw IllegalStateException("The phone's voice produced no audio")
            if (pcm.size().toLong() + 44L > MAX_WAV_BYTES) {
                throw IllegalStateException("Rendered audio exceeds size limit")
            }
            val tmp = File(dir, "$key.wav.part")
            writeWav(tmp, fmt, pcm.toByteArray())
            if (!tmp.renameTo(out)) throw IllegalStateException("Could not save the spoken reading")
            prune(dir)
            return result(out, pcm.size().toDouble() / fmt.byteRate.toDouble(), voice?.name, false)
        } finally {
            parts.deleteRecursively()
        }
    }

    private fun result(file: File, durationSec: Double, voice: String?, cached: Boolean) = JSObject().apply {
        put("path", file.absolutePath)
        put("durationSec", durationSec)
        put("voice", voice)
        put("cached", cached)
    }

    /**
     * The engine, released with the plugin. The activity (and so this plugin) is recreated on
     * some configuration changes, such as folding or unfolding a Pixel Fold; without this each
     * one leaked a bound TextToSpeech engine and a thread.
     */
    override fun onDestroy() {
        // Not under engineLock: a thread starting the engine holds it while it waits for the
        // init callback on this (main) thread. It sees [destroyed] and shuts its engine down.
        destroyed = true
        worker.shutdownNow()
        probe.shutdownNow()
        runCatching { tts?.shutdown() }
        tts = null
        super.onDestroy()
    }

    @Volatile
    private var destroyed = false

    /** Start the engine once and wait for it; called on the worker or probe thread. */
    private fun engine(timeoutSec: Long = 15): TextToSpeech = synchronized(engineLock) { startEngine(timeoutSec) }

    private fun startEngine(timeoutSec: Long): TextToSpeech {
        tts?.let { return it }
        val latch = CountDownLatch(1)
        var status = TextToSpeech.ERROR
        // The init callback arrives on the main thread, which this worker does not block.
        val engine = TextToSpeech(appContext) { s ->
            status = s
            latch.countDown()
        }
        if (!latch.await(timeoutSec, TimeUnit.SECONDS)) {
            engine.shutdown()
            throw EngineTimeout()
        }
        if (status != TextToSpeech.SUCCESS) {
            engine.shutdown()
            throw IllegalStateException("This phone has no text-to-speech voice available")
        }
        if (destroyed) {
            engine.shutdown()
            throw IllegalStateException("The app is closing")
        }
        engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String) {}
            override fun onDone(utteranceId: String) {
                pending.remove(utteranceId)?.countDown()
            }
            @Deprecated("Deprecated in Java")
            override fun onError(utteranceId: String) {
                failed.add(utteranceId)
                pending.remove(utteranceId)?.countDown()
            }
            override fun onError(utteranceId: String, errorCode: Int) {
                failed.add(utteranceId)
                pending.remove(utteranceId)?.countDown()
            }
        })
        tts = engine
        return engine
    }

    /** Prefer an installed, offline British voice; then any offline English voice. */
    private fun chooseVoice(engine: TextToSpeech, want: Locale): Voice? {
        val voices = runCatching { engine.voices }.getOrNull().orEmpty().filter { v ->
            v.locale.language == want.language &&
                !v.isNetworkConnectionRequired &&
                v.features?.contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED) != true
        }
        val pick = voices.sortedWith(
            compareByDescending<Voice> { it.locale.country.equals(want.country, ignoreCase = true) }
                .thenByDescending { it.quality }
                .thenBy { it.latency }
                .thenBy { it.name },
        ).firstOrNull()
        if (pick != null && engine.setVoice(pick) == TextToSpeech.SUCCESS) return pick
        val r = engine.setLanguage(want)
        if (r == TextToSpeech.LANG_MISSING_DATA || r == TextToSpeech.LANG_NOT_SUPPORTED) engine.setLanguage(Locale.UK)
        return engine.voice
    }

    private fun synthesizeOne(engine: TextToSpeech, text: String, file: File, id: String) {
        val latch = CountDownLatch(1)
        pending[id] = latch
        failed.remove(id)
        val params = Bundle().apply { putString(TextToSpeech.Engine.KEY_PARAM_UTTERANCE_ID, id) }
        if (engine.synthesizeToFile(text, params, file, id) != TextToSpeech.SUCCESS) {
            pending.remove(id)
            throw IllegalStateException("The phone's voice refused a passage")
        }
        if (!latch.await(60, TimeUnit.SECONDS)) {
            pending.remove(id)
            throw IllegalStateException("The phone's voice timed out")
        }
        if (failed.remove(id)) Log.w(TAG, "utterance $id failed; skipping it")
    }

    /* ------------------------------------ WAV ------------------------------------ */

    private fun readWav(file: File): WavData? {
        val fileLen = file.length()
        if (!file.isFile || fileLen < 12L || fileLen > MAX_WAV_BYTES) return null
        val all = file.readBytes()
        val totalLen = all.size.toLong()
        if (totalLen < 12L) return null
        val bb = ByteBuffer.wrap(all).order(ByteOrder.LITTLE_ENDIAN)
        if (String(all, 0, 4) != "RIFF" || String(all, 8, 4) != "WAVE") return null
        var pos = 12L
        var format: WavFormat? = null
        while (pos + 8L <= totalLen) {
            val posInt = pos.toInt()
            val id = String(all, posInt, 4)
            val size = bb.getInt(posInt + 4).toLong() and 0xFFFFFFFFL
            val body = pos + 8L
            if (id == "fmt ") {
                if (size < 16L || body + 16L > totalLen) return null
                val bodyInt = body.toInt()
                val channels = bb.getShort(bodyInt + 2).toInt() and 0xFFFF
                val sampleRate = bb.getInt(bodyInt + 4)
                val bitsPerSample = bb.getShort(bodyInt + 14).toInt() and 0xFFFF
                if (channels <= 0 || sampleRate <= 0 || bitsPerSample <= 0 || bitsPerSample % 8 != 0) return null
                val fmt = WavFormat(channels, sampleRate, bitsPerSample)
                if (
                    fmt.blockAlign <= 0L ||
                    fmt.blockAlign > Short.MAX_VALUE.toLong() ||
                    fmt.byteRate <= 0L ||
                    fmt.byteRate > Int.MAX_VALUE.toLong()
                ) {
                    return null
                }
                format = fmt
            } else if (id == "data" && format != null) {
                // Some engines stream the file and leave the size at 0 or too large.
                val remaining = totalLen - body
                val len = if (size == 0L || size > remaining) remaining else size
                val alignedLen = len - (len % format.blockAlign)
                val end = body + alignedLen
                if (alignedLen < 0L || end > totalLen) return null
                return WavData(format, all.copyOfRange(body.toInt(), end.toInt()))
            }
            if (size > totalLen - body) return null
            val nextPos = body + size + (size and 1L)
            if (nextPos <= pos || nextPos > totalLen) return null
            pos = nextPos
        }
        return null
    }

    /** Drop the engine's own leading and trailing silence so our pauses set the pace. */
    private fun trimSilence(wav: WavData): ByteArray {
        val f = wav.format
        if (f.bitsPerSample != 16) return wav.bytes
        val blockAlign = f.blockAlign
        if (blockAlign <= 0L) return ByteArray(0)
        val bb = ByteBuffer.wrap(wav.bytes).order(ByteOrder.LITTLE_ENDIAN)
        val totalBytes = wav.bytes.size.toLong()
        val frames = totalBytes / blockAlign
        val threshold = 100 // about -50 dBFS
        fun loud(frame: Long): Boolean {
            val frameOffset = frame * blockAlign
            for (c in 0 until f.channels) {
                val sampleOffset = frameOffset + c.toLong() * 2L
                if (sampleOffset + 2L > totalBytes) return false
                if (Math.abs(bb.getShort(sampleOffset.toInt()).toInt()) > threshold) return true
            }
            return false
        }
        var a = 0L
        while (a < frames && !loud(a)) a++
        var b = frames
        while (b > a && !loud(b - 1L)) b--
        if (a >= b) return ByteArray(0)
        val keep = (0.04 * f.sampleRate.toDouble()).toLong()
        a = (a - keep).coerceAtLeast(0L)
        b = (b + keep).coerceAtMost(frames)
        val startByte = a * blockAlign
        val endByte = b * blockAlign
        if (startByte < 0L || endByte < startByte || endByte > totalBytes) return ByteArray(0)
        return wav.bytes.copyOfRange(startByte.toInt(), endByte.toInt())
    }

    private fun silence(f: WavFormat, seconds: Double): ByteArray {
        if (!seconds.isFinite() || seconds <= 0.0) return ByteArray(0)
        val blockAlign = f.blockAlign
        if (blockAlign <= 0L) return ByteArray(0)
        val clampedSec = seconds.coerceAtMost(MAX_SILENCE_SEC)
        val frames = (clampedSec * f.sampleRate.toDouble()).toLong()
        if (frames <= 0L) return ByteArray(0)
        val maxFrames = minOf(MAX_SILENCE_BYTES, Int.MAX_VALUE.toLong()) / blockAlign
        if (frames > maxFrames) {
            throw IllegalStateException("Silence buffer size exceeds limit")
        }
        val byteCount = frames * blockAlign
        return ByteArray(byteCount.toInt())
    }

    private fun writeWav(file: File, f: WavFormat, pcm: ByteArray) {
        val riffSize = 36L + pcm.size.toLong()
        if (riffSize > Int.MAX_VALUE.toLong() || f.byteRate > Int.MAX_VALUE.toLong() || f.blockAlign > Short.MAX_VALUE.toLong()) {
            throw IllegalStateException("Rendered audio exceeds WAV limits")
        }
        val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN).apply {
            put("RIFF".toByteArray()); putInt(riffSize.toInt()); put("WAVE".toByteArray())
            put("fmt ".toByteArray()); putInt(16); putShort(1); putShort(f.channels.toShort())
            putInt(f.sampleRate); putInt(f.byteRate.toInt()); putShort(f.blockAlign.toShort())
            putShort(f.bitsPerSample.toShort())
            put("data".toByteArray()); putInt(pcm.size)
        }
        FileOutputStream(file).use { out ->
            out.write(header.array())
            out.write(pcm)
        }
    }

    private fun durationOf(wav: WavData) = wav.bytes.size.toDouble() / wav.format.byteRate.toDouble()

    /** Keep the few most recently used readings. */
    private fun prune(dir: File) {
        dir.listFiles { f -> f.name.endsWith(".wav") }
            ?.sortedByDescending { it.lastModified() }
            ?.drop(KEEP_FILES)
            ?.forEach { it.delete() }
    }

    /** Split text to the engine's input limit, at sentence, clause or word boundaries. */
    private fun chunk(text: String, max: Int): List<String> {
        if (text.length <= max) return listOf(text)
        val out = mutableListOf<String>()
        var rest = text
        while (rest.length > max) {
            val window = rest.substring(0, max)
            val cut = listOf(". ", "; ", ", ", " ").map { window.lastIndexOf(it) }.firstOrNull { it > max / 3 }
                ?.plus(1) ?: max
            out.add(rest.substring(0, cut).trim())
            rest = rest.substring(cut).trim()
        }
        if (rest.isNotEmpty()) out.add(rest)
        return out
    }
}
