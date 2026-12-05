package com.chainsawmusic.app;

import android.content.Intent;
import android.os.Bundle;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(ChainsawPlugin.class);
        super.onCreate(savedInstanceState);
        if (bridge == null) return;

        // Media, cover cache and local files are served by the app (see ChainsawWebViewClient)
        bridge.setWebViewClient(new ChainsawWebViewClient(bridge));

        WebView webView = bridge.getWebView();
        WebSettings settings = webView.getSettings();
        // Songs follow one another without a tap, as on the desktop app
        settings.setMediaPlaybackRequiresUserGesture(false);
        // The page never needs direct file or content access: everything goes through /_chainsaw/
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setGeolocationEnabled(false);
        // The page keeps running while the app is in the background (it picks the next
        // song): without this, Android lowers its process priority when it is not visible
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
            webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        }

        // Back closes panels and goes back inside the app; at the top level the app is
        // sent to the background (the music keeps playing) instead of being closed
        handleShare(getIntent());

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                ChainsawPlugin plugin = ChainsawPlugin.instance();
                if (plugin != null) plugin.sendBackButton();
                else moveTaskToBack(true);
            }
        });
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleShare(intent);
    }

    /** "Compartir" → Chainsaw Music: the shared text (usually a YouTube link) goes to the page. */
    private void handleShare(Intent intent) {
        if (intent == null || !Intent.ACTION_SEND.equals(intent.getAction())) return;
        if (!"text/plain".equals(intent.getType())) return;
        CharSequence text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
        if (text != null) ChainsawPlugin.deliverSharedText(text.toString());
        intent.setAction(Intent.ACTION_MAIN); // not handled again on rotation
    }
}
