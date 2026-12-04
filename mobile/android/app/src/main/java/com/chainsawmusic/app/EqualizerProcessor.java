package com.chainsawmusic.app;

import androidx.annotation.OptIn;
import androidx.media3.common.C;
import androidx.media3.common.audio.BaseAudioProcessor;
import androidx.media3.common.util.UnstableApi;
import java.nio.ByteBuffer;

/**
 * The desktop app's 10-band equalizer (audio.js) for the native player: the same bands
 * (32 Hz … 16 kHz), a low shelf, eight peaking filters (Q 1.4) and a high shelf, as
 * Web Audio's BiquadFilterNode computes them (RBJ cookbook).
 * Gains come from {@link AudioEffects}, shared by both decks.
 * Boosting would push loud songs past full scale and distort them, so the signal is
 * lowered by the largest boost first (headroom): the curve is the same, without clipping.
 */
@OptIn(markerClass = UnstableApi.class)
final class EqualizerProcessor extends BaseAudioProcessor {

    static final float[] FREQUENCIES = { 32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000 };
    private static final double PEAK_Q = 1.4;

    private int seenVersion = -1;   // AudioEffects.eqVersion the coefficients are for
    private boolean dirty = true;

    // Per band: b0, b1, b2, a1, a2 (normalized by a0)
    private double[][] coeffs = new double[FREQUENCIES.length][5];
    private double[][][] state = new double[0][FREQUENCIES.length][2];
    private double headroom = 1.0;
    private boolean flat = true;
    private int sampleRate;
    private int channels;

    // Trailing-silence detection (PlaybackService skips a song's silent ending):
    // consecutive input frames quieter than about -50 dBFS, counted since the last
    // loud sample. The decoder runs slightly ahead of what is heard, which is fine.
    private static final int SILENCE_LEVEL = 100; // of 32767
    private volatile long silentFrames = 0;
    private volatile int silenceRate = 44100;

    /** How long the audio has been silent, in milliseconds (0 while there is sound). */
    long silentMillis() {
        return silentFrames * 1000L / Math.max(1, silenceRate);
    }

    private void measureSilence(ByteBuffer input) {
        int start = input.position();
        int end = input.limit();
        int lastLoud = -1;
        for (int i = start; i + 1 < end; i += 2) {
            int v = input.getShort(i);
            if (v > SILENCE_LEVEL || v < -SILENCE_LEVEL) lastLoud = i;
        }
        int ch = Math.max(1, channels);
        long frames = (end - start) / (2L * ch);
        if (lastLoud < 0) {
            silentFrames += frames;
        } else {
            silentFrames = (end - lastLoud - 2) / (2L * ch);
        }
    }

    @Override
    protected AudioFormat onConfigure(AudioFormat input) {
        // 16-bit PCM is what the decoders deliver; anything else plays without the EQ
        if (input.encoding != C.ENCODING_PCM_16BIT || input.channelCount <= 0) return AudioFormat.NOT_SET;
        return input;
    }

    @Override
    protected void onFlush() {
        sampleRate = inputAudioFormat.sampleRate;
        channels = inputAudioFormat.channelCount;
        state = new double[channels][FREQUENCIES.length][2];
        dirty = true;
        silentFrames = 0; // new song or seek: start counting again
        silenceRate = Math.max(1, sampleRate);
    }

    @Override
    protected void onReset() {
        state = new double[0][FREQUENCIES.length][2];
    }

    @Override
    public void queueInput(ByteBuffer input) {
        int bytes = input.remaining();
        if (bytes == 0) return;
        if (dirty || seenVersion != AudioEffects.eqVersion) recompute();
        measureSilence(input);

        ByteBuffer out = replaceOutputBuffer(bytes);
        if (flat || channels == 0) {
            out.put(input);
            out.flip();
            return;
        }
        int frames = bytes / (2 * channels);
        for (int f = 0; f < frames; f++) {
            for (int ch = 0; ch < channels; ch++) {
                double x = input.getShort() / 32768.0 * headroom;
                double[][] st = state[ch];
                for (int b = 0; b < coeffs.length; b++) {
                    double[] c = coeffs[b];
                    double[] z = st[b];
                    double y = c[0] * x + z[0];
                    z[0] = c[1] * x - c[3] * y + z[1];
                    z[1] = c[2] * x - c[4] * y;
                    x = y;
                }
                if (x > 1.0) x = 1.0;
                else if (x < -1.0) x = -1.0;
                out.putShort((short) Math.round(x * 32767.0));
            }
        }
        // An incomplete last frame (never expected) is dropped rather than misaligned
        input.position(input.limit());
        out.flip();
    }

    private void recompute() {
        dirty = false;
        seenVersion = AudioEffects.eqVersion;
        float[] gains = AudioEffects.eqGains;
        boolean allFlat = true;
        float maxBoost = 0;
        for (float g : gains) {
            if (Math.abs(g) > 0.01f) allFlat = false;
            maxBoost = Math.max(maxBoost, g);
        }
        headroom = Math.pow(10, -maxBoost / 20.0);
        if (sampleRate <= 0) {
            // Not configured yet: pass the audio through and compute on the next buffer
            flat = true;
            dirty = true;
            return;
        }
        flat = allFlat;
        double[][] next = new double[FREQUENCIES.length][];
        for (int i = 0; i < FREQUENCIES.length; i++) {
            int type = i == 0 ? 0 : (i == FREQUENCIES.length - 1 ? 2 : 1);
            next[i] = biquad(type, Math.min(FREQUENCIES[i], sampleRate * 0.45), gains[i], sampleRate);
        }
        coeffs = next;
    }

    /** type 0 = low shelf, 1 = peaking, 2 = high shelf. */
    private static double[] biquad(int type, double freq, double gainDb, double rate) {
        double a = Math.pow(10, gainDb / 40.0);
        double w0 = 2 * Math.PI * freq / rate;
        double cos = Math.cos(w0);
        double sin = Math.sin(w0);
        double b0, b1, b2, a0, a1, a2;
        if (type == 1) {
            double alpha = sin / (2 * PEAK_Q);
            b0 = 1 + alpha * a;
            b1 = -2 * cos;
            b2 = 1 - alpha * a;
            a0 = 1 + alpha / a;
            a1 = -2 * cos;
            a2 = 1 - alpha / a;
        } else {
            // Shelf slope S = 1, as Web Audio's lowshelf/highshelf
            double alpha = sin / 2 * Math.sqrt(2);
            double sqA = 2 * Math.sqrt(a) * alpha;
            if (type == 0) {
                b0 = a * ((a + 1) - (a - 1) * cos + sqA);
                b1 = 2 * a * ((a - 1) - (a + 1) * cos);
                b2 = a * ((a + 1) - (a - 1) * cos - sqA);
                a0 = (a + 1) + (a - 1) * cos + sqA;
                a1 = -2 * ((a - 1) + (a + 1) * cos);
                a2 = (a + 1) + (a - 1) * cos - sqA;
            } else {
                b0 = a * ((a + 1) + (a - 1) * cos + sqA);
                b1 = -2 * a * ((a - 1) + (a + 1) * cos);
                b2 = a * ((a + 1) + (a - 1) * cos - sqA);
                a0 = (a + 1) - (a - 1) * cos + sqA;
                a1 = 2 * ((a - 1) - (a + 1) * cos);
                a2 = (a + 1) - (a - 1) * cos - sqA;
            }
        }
        return new double[] { b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0 };
    }
}
