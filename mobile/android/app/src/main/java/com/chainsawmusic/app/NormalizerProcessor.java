package com.chainsawmusic.app;

import androidx.annotation.OptIn;
import androidx.media3.common.C;
import androidx.media3.common.audio.BaseAudioProcessor;
import androidx.media3.common.util.UnstableApi;
import java.nio.ByteBuffer;

/**
 * Loudness normalization for the native player, as in the desktop app (audio.js): each
 * song is brought towards −14 dB RMS, with at most +10 dB of boost, ramping in over
 * about half a second.
 *
 * The desktop app decodes the first megabyte of the file beforehand; here the level is
 * measured while the song plays: the first 2 s of sound (silence is not counted) set
 * the gain, which keeps being refined up to 15 s of sound and then stays fixed, so the
 * volume does not pump within a song. A soft limiter keeps boosted peaks below full
 * scale instead of clipping them (which sounds like crackling).
 *
 * {@link #newSong()} restarts the measurement; seeking within a song keeps it.
 */
@OptIn(markerClass = UnstableApi.class)
final class NormalizerProcessor extends BaseAudioProcessor {

    private static final double TARGET_RMS = Math.pow(10, -14 / 20.0);
    private static final double MAX_GAIN = Math.pow(10, 10 / 20.0);
    private static final double MIN_GAIN = Math.pow(10, -20 / 20.0);
    private static final double SILENCE = Math.pow(10, -50 / 20.0);
    private static final double FIRST_ESTIMATE_SECONDS = 2.0;
    private static final double FREEZE_SECONDS = 15.0;
    private static final double LIMIT = 0.89; // the limiter starts acting here (−1 dBFS)

    private int channels;
    private int sampleRate = 44100;
    private double rampCoeff;

    private volatile boolean resetRequested = true;
    private double sumSquares;
    private long measuredFrames;
    private double targetGain = 1.0;
    private double gain = 1.0;

    /** A new song starts on this deck: measure it from scratch. Safe from any thread. */
    void newSong() {
        resetRequested = true;
    }

    @Override
    protected AudioFormat onConfigure(AudioFormat input) {
        if (input.encoding != C.ENCODING_PCM_16BIT || input.channelCount <= 0) return AudioFormat.NOT_SET;
        return input;
    }

    @Override
    protected void onFlush() {
        channels = inputAudioFormat.channelCount;
        sampleRate = Math.max(1, inputAudioFormat.sampleRate);
        rampCoeff = 1 - Math.exp(-1.0 / (0.5 * sampleRate)); // ~0.5 s to settle
    }

    @Override
    public void queueInput(ByteBuffer input) {
        int bytes = input.remaining();
        if (bytes == 0) return;
        if (resetRequested) {
            resetRequested = false;
            sumSquares = 0;
            measuredFrames = 0;
            targetGain = 1.0;
        }
        boolean enabled = AudioEffects.normalizationEnabled && channels > 0;
        ByteBuffer out = replaceOutputBuffer(bytes);
        if (!enabled && Math.abs(gain - 1.0) < 1e-4) {
            gain = 1.0;
            out.put(input);
            out.flip();
            return;
        }

        int frames = bytes / (2 * channels);
        boolean measuring = enabled && measuredFrames < FREEZE_SECONDS * sampleRate;
        double[] frame = new double[channels];
        for (int f = 0; f < frames; f++) {
            double energy = 0;
            double framePeak = 0;
            for (int ch = 0; ch < channels; ch++) {
                double x = input.getShort() / 32768.0;
                frame[ch] = x;
                energy += x * x;
                framePeak = Math.max(framePeak, Math.abs(x));
            }
            if (measuring && framePeak > SILENCE) {
                sumSquares += energy / channels;
                measuredFrames++;
                // Re-estimate every ~0.1 s once there is enough sound
                if (measuredFrames >= FIRST_ESTIMATE_SECONDS * sampleRate && measuredFrames % (sampleRate / 10 + 1) == 0) {
                    double rms = Math.sqrt(sumSquares / measuredFrames);
                    targetGain = Math.max(MIN_GAIN, Math.min(MAX_GAIN, TARGET_RMS / Math.max(rms, 1e-6)));
                }
                if (measuredFrames >= FREEZE_SECONDS * sampleRate) measuring = false;
            }

            double goal = enabled ? targetGain : 1.0;
            gain += (goal - gain) * rampCoeff;

            for (int ch = 0; ch < channels; ch++) {
                double y = frame[ch] * gain;
                double a = Math.abs(y);
                if (a > LIMIT) {
                    // Soft knee: approaches full scale smoothly instead of clipping
                    double over = (a - LIMIT) / (1 - LIMIT);
                    y = Math.signum(y) * (LIMIT + (1 - LIMIT) * Math.tanh(over));
                }
                out.putShort((short) Math.round(y * 32767.0));
            }
        }
        input.position(input.limit());
        out.flip();
    }
}
