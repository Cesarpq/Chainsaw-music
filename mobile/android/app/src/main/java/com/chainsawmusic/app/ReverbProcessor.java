package com.chainsawmusic.app;

import androidx.annotation.OptIn;
import androidx.media3.common.C;
import androidx.media3.common.audio.BaseAudioProcessor;
import androidx.media3.common.util.UnstableApi;
import java.nio.ByteBuffer;

/**
 * Room reverb for the native player ("slowed + reverb"), standing in for the desktop
 * app's convolution reverb (a ~2.5 s decaying tail). It is a Freeverb network (8 comb
 * and 4 all-pass filters per channel), cheap enough for a phone, mixed like audio.js:
 * wet = wetness, dry = 1 − wetness × 0.4.
 * Settings come from {@link AudioEffects} and are read on every buffer.
 */
@OptIn(markerClass = UnstableApi.class)
final class ReverbProcessor extends BaseAudioProcessor {

    private static final int[] COMB_TUNING = { 1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617 };
    private static final int[] ALLPASS_TUNING = { 556, 441, 341, 225 };
    private static final int STEREO_SPREAD = 23;
    private static final double FEEDBACK = 0.7 + 0.28 * 0.86; // room size for a long tail
    private static final double DAMP = 0.25;
    private static final double INPUT_GAIN = 0.015;
    private static final double WET_SCALE = 3.0;

    private int channels;
    private double[][][] comb;      // [channel][filter][buffer]
    private int[][] combIndex;
    private double[][] combStore;   // low-pass state inside each comb
    private double[][][] allpass;
    private int[][] allpassIndex;
    private boolean wasEnabled;

    @Override
    protected AudioFormat onConfigure(AudioFormat input) {
        if (input.encoding != C.ENCODING_PCM_16BIT || input.channelCount <= 0) return AudioFormat.NOT_SET;
        return input;
    }

    @Override
    protected void onFlush() {
        channels = inputAudioFormat.channelCount;
        double scale = inputAudioFormat.sampleRate / 44100.0;
        comb = new double[channels][COMB_TUNING.length][];
        combIndex = new int[channels][COMB_TUNING.length];
        combStore = new double[channels][COMB_TUNING.length];
        allpass = new double[channels][ALLPASS_TUNING.length][];
        allpassIndex = new int[channels][ALLPASS_TUNING.length];
        for (int ch = 0; ch < channels; ch++) {
            int spread = (ch % 2) * STEREO_SPREAD;
            for (int i = 0; i < COMB_TUNING.length; i++) {
                comb[ch][i] = new double[Math.max(1, (int) ((COMB_TUNING[i] + spread) * scale))];
            }
            for (int i = 0; i < ALLPASS_TUNING.length; i++) {
                allpass[ch][i] = new double[Math.max(1, (int) ((ALLPASS_TUNING[i] + spread) * scale))];
            }
        }
    }

    @Override
    protected void onReset() {
        comb = null;
        allpass = null;
    }

    private void clearTail() {
        if (comb == null) return;
        for (int ch = 0; ch < channels; ch++) {
            for (double[] b : comb[ch]) java.util.Arrays.fill(b, 0);
            for (double[] b : allpass[ch]) java.util.Arrays.fill(b, 0);
            java.util.Arrays.fill(combStore[ch], 0);
        }
    }

    @Override
    public void queueInput(ByteBuffer input) {
        int bytes = input.remaining();
        if (bytes == 0) return;
        ByteBuffer out = replaceOutputBuffer(bytes);
        boolean enabled = AudioEffects.reverbEnabled && comb != null;
        if (!enabled) {
            wasEnabled = false;
            out.put(input);
            out.flip();
            return;
        }
        if (!wasEnabled) {
            clearTail(); // no leftover tail from the last time it was on
            wasEnabled = true;
        }
        double wet = AudioEffects.reverbWetness;
        double dry = 1 - wet * 0.4;
        int frames = bytes / (2 * channels);
        double[] in = new double[channels];
        for (int f = 0; f < frames; f++) {
            double mono = 0;
            for (int ch = 0; ch < channels; ch++) {
                in[ch] = input.getShort() / 32768.0;
                mono += in[ch];
            }
            double feed = mono * INPUT_GAIN;
            for (int ch = 0; ch < channels; ch++) {
                double acc = 0;
                double[][] combs = comb[ch];
                for (int i = 0; i < combs.length; i++) {
                    double[] buf = combs[i];
                    int idx = combIndex[ch][i];
                    double y = buf[idx];
                    combStore[ch][i] = y * (1 - DAMP) + combStore[ch][i] * DAMP;
                    buf[idx] = feed + combStore[ch][i] * FEEDBACK;
                    combIndex[ch][i] = idx + 1 == buf.length ? 0 : idx + 1;
                    acc += y;
                }
                double[][] aps = allpass[ch];
                for (int i = 0; i < aps.length; i++) {
                    double[] buf = aps[i];
                    int idx = allpassIndex[ch][i];
                    double b = buf[idx];
                    buf[idx] = acc + b * 0.5;
                    acc = b - acc;
                    allpassIndex[ch][i] = idx + 1 == buf.length ? 0 : idx + 1;
                }
                double y = in[ch] * dry + acc * wet * WET_SCALE;
                if (y > 1.0) y = 1.0;
                else if (y < -1.0) y = -1.0;
                out.putShort((short) Math.round(y * 32767.0));
            }
        }
        input.position(input.limit());
        out.flip();
    }
}
