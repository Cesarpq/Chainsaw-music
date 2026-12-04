package com.chainsawmusic.app;

/**
 * Sound settings shared by the native player's two decks (each has its own
 * EqualizerProcessor and ReverbProcessor). Written from the plugin, read by the audio
 * thread on every buffer.
 */
final class AudioEffects {
    private AudioEffects() {}

    static volatile float[] eqGains = new float[EqualizerProcessor.FREQUENCIES.length];
    static volatile int eqVersion = 0;

    static volatile boolean normalizationEnabled = false;

    static volatile boolean reverbEnabled = false;
    static volatile float reverbWetness = 0.35f;

    static void setEqGains(float[] gains) {
        float[] copy = new float[EqualizerProcessor.FREQUENCIES.length];
        for (int i = 0; i < copy.length && gains != null && i < gains.length; i++) {
            copy[i] = Math.max(-24f, Math.min(24f, gains[i]));
        }
        eqGains = copy;
        eqVersion++;
    }

    static void setReverb(boolean enabled, float wetness) {
        reverbWetness = Math.max(0f, Math.min(1f, wetness));
        reverbEnabled = enabled;
    }
}
