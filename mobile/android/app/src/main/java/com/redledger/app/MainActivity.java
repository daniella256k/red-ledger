package com.redledger.app;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.system.ErrnoException;
import android.system.Os;
import android.util.Log;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.core.splashscreen.SplashScreen;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.WebViewListener;
import java.io.File;

public class MainActivity extends BridgeActivity {

    /** Whether the app is on screen, so notifications are only sent when it isn't. */
    static volatile boolean onScreen = false;

    private static boolean environmentReady = false;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        SplashScreen.installSplashScreen(this);
        prepareNode();
        registerPlugin(HostPlugin.class);
        // Made anew by Android: what it was first opened with, such as a share, has been dealt with.
        if (savedInstanceState != null) setIntent(new Intent(Intent.ACTION_MAIN));
        super.onCreate(savedInstanceState);
        if (bridge == null) return;
        bridge.setWebViewClient(new PageClient(bridge));
        bridge.addWebViewListener(new WebViewListener() {
            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                // Android may end the page's process to free memory. The backend
                // carries on, so open a new page instead of losing the app.
                recreate();
                return true;
            }
        });
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                bridge.getWebView().evaluateJavascript("window.__rlBack ? window.__rlBack() : false", (handled) -> {
                    if (!"true".equals(handled)) moveTaskToBack(true);
                });
            }
        });
    }

    @Override
    public void onStart() {
        super.onStart();
        onScreen = true;
        ReplyService.clearFinished(this);
    }

    @Override
    public void onStop() {
        super.onStop();
        onScreen = false;
    }

    /** What the backend reads from its environment. Node starts once per app launch, inside super.onCreate. */
    private void prepareNode() {
        if (environmentReady) return;
        environmentReady = true;
        // Left by the last run, whose port may belong to another app by now.
        Backend.infoFile(this).delete();
        try {
            Os.setenv("HOME", getFilesDir().getAbsolutePath(), true);
            Os.setenv("RL_SQLITE_ADDON", new File(getApplicationInfo().nativeLibraryDir, "libbetter_sqlite3.so").getAbsolutePath(), true);
            Os.setenv("NODE_OPTIONS", "--max-old-space-size=1024", true);
            Os.setenv("NODE_COMPILE_CACHE", new File(getCacheDir(), "node-compile").getAbsolutePath(), true);
            String key = KeyVault.masterKey(this);
            if (key != null) Os.setenv("RL_MASTER_KEY", key, true);
        } catch (ErrnoException err) {
            Log.e("RedLedger", "Could not set up Node's environment", err);
        }
    }

    /** Serves stored images and clips (see the patch in scripts/build-web.mjs); the rest is Capacitor's. */
    private static final class PageClient extends BridgeWebViewClient {

        private final Bridge bridge;

        PageClient(Bridge bridge) {
            super(bridge);
            this.bridge = bridge;
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri url = request.getUrl();
            if ("localhost".equals(url.getHost()) && "/_rlblob_".equals(url.getPath())) {
                String source = url.getQueryParameter("u");
                String id = source != null && source.startsWith("x://") ? source.substring(4) : null;
                return Backend.blob(bridge.getContext(), id, request.getRequestHeaders().get("Range"));
            }
            return super.shouldInterceptRequest(view, request);
        }
    }
}
