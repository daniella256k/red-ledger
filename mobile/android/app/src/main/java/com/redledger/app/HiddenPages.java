package com.redledger.app;

import android.annotation.SuppressLint;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.print.PdfWriter;
import android.print.PrintAttributes;
import android.view.ViewGroup;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.appcompat.app.AppCompatActivity;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

/**
 * Pages nobody sees, which draw diagrams, drawings, video frames and PDFs:
 * the hidden windows Electron opens for them on a desktop. Each has no
 * network, no storage and no way back into the app. Main thread only.
 */
final class HiddenPages {

    interface Result {
        /** One of the two is null. */
        void done(String value, String error);
    }

    /** Every request to it is answered here; the name can't exist on the internet. */
    private static final String ORIGIN = "https://render.invalid";
    private static final String POLICY =
        "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src 'self'";

    private final AppCompatActivity activity;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Map<String, Page> pages = new HashMap<>();

    HiddenPages(AppCompatActivity activity) {
        this.activity = activity;
    }

    private static final class Page extends WebViewClient {

        final WebView view;
        final AppCompatActivity activity;
        volatile byte[] html = new byte[0];
        volatile String blobId;
        boolean gone = false;
        Result loading;

        Page(WebView view, AppCompatActivity activity) {
            this.view = view;
            this.activity = activity;
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri url = request.getUrl();
            if (url.toString().equals(ORIGIN + "/")) {
                Map<String, String> headers = new HashMap<>();
                headers.put("Content-Security-Policy", POLICY);
                return new WebResourceResponse("text/html", "utf-8", 200, "OK", headers, new ByteArrayInputStream(html));
            }
            if (blobId != null && url.toString().equals(ORIGIN + "/clip")) {
                return Backend.blob(activity, blobId, request.getRequestHeaders().get("Range"));
            }
            return Backend.empty(403, "Blocked");
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            return true;
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            Result result = loading;
            loading = null;
            if (result != null) result.done("null", null);
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            gone = true;
            Result result = loading;
            loading = null;
            if (result != null) result.done(null, "The hidden page was closed by Android");
            return true;
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    void create(String id, int width, int height, boolean javascript) {
        WebView view = new WebView(activity);
        WebSettings settings = view.getSettings();
        settings.setJavaScriptEnabled(javascript);
        settings.setBlockNetworkLoads(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setGeolocationEnabled(false);
        settings.setTextZoom(100);
        view.setFocusable(false);
        Page page = new Page(view, activity);
        view.setWebViewClient(page);
        // Behind the app's own page, which covers it: pages off the screen don't draw.
        float density = activity.getResources().getDisplayMetrics().density;
        ViewGroup.LayoutParams size = new ViewGroup.LayoutParams(Math.round(width * density), Math.round(height * density));
        ((ViewGroup) activity.findViewById(android.R.id.content)).addView(view, 0, size);
        pages.put(id, page);
    }

    private Page find(String id, Result result) {
        Page page = pages.get(id);
        if (page != null && !page.gone) return page;
        result.done(null, "The hidden page is closed");
        return null;
    }

    void load(String id, String html, String blobId, Result result) {
        Page page = find(id, result);
        if (page == null) return;
        page.html = (blobId == null ? html : "<!doctype html><video src=\"/clip\" preload=\"auto\" muted playsinline></video>")
            .getBytes(StandardCharsets.UTF_8);
        page.blobId = blobId;
        page.loading = result;
        page.view.loadUrl(ORIGIN + "/");
    }

    void run(String id, String code, boolean expression, Result result) {
        Page page = find(id, result);
        if (page == null) return;
        if (!expression) {
            page.view.evaluateJavascript(code, (ignored) -> result.done("null", null));
            return;
        }
        // evaluateJavascript doesn't wait for promises, so the answer is left on the page and looked for.
        String started = "globalThis.__rl = null; (async () => { const value = " + code + "\n; return value })().then("
            + "(value) => { globalThis.__rl = JSON.stringify({ json: JSON.stringify(value ?? null) }) },"
            + "(err) => { globalThis.__rl = JSON.stringify({ error: String(err && err.message || err) }) }); 0";
        page.view.evaluateJavascript(started, (ignored) -> look(id, result));
    }

    private void look(String id, Result result) {
        Page page = find(id, result);
        if (page == null) return;
        page.view.evaluateJavascript("globalThis.__rl", (value) -> {
            if (value == null || "null".equals(value)) {
                handler.postDelayed(() -> look(id, result), 40);
                return;
            }
            try {
                JSONObject answer = new JSONObject((String) new JSONTokener(value).nextValue());
                if (answer.has("error")) result.done(null, answer.getString("error"));
                else result.done(answer.getString("json"), null);
            } catch (JSONException | ClassCastException err) {
                result.done(null, "The hidden page gave no usable answer");
            }
        });
    }

    void pdf(String id, File file, Result result) {
        Page page = find(id, result);
        if (page == null) return;
        // The document's own @page rule sets its margins.
        PrintAttributes attributes = new PrintAttributes.Builder()
            .setMediaSize(PrintAttributes.MediaSize.ISO_A4)
            .setResolution(new PrintAttributes.Resolution("pdf", "pdf", 300, 300))
            .setMinMargins(PrintAttributes.Margins.NO_MARGINS)
            .setColorMode(PrintAttributes.COLOR_MODE_COLOR)
            .build();
        PdfWriter.write(page.view.createPrintDocumentAdapter("document"), attributes, file, (error) -> result.done(error == null ? "null" : null, error));
    }

    void destroy(String id) {
        Page page = pages.remove(id);
        if (page == null) return;
        page.gone = true;
        ViewGroup parent = (ViewGroup) page.view.getParent();
        if (parent != null) parent.removeView(page.view);
        page.view.destroy();
    }

    void destroyAll() {
        for (String id : pages.keySet().toArray(new String[0])) destroy(id);
    }
}
