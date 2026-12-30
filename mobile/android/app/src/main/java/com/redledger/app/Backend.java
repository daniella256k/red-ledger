package com.redledger.app;

import android.content.Context;
import android.webkit.WebResourceResponse;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;
import org.json.JSONException;
import org.json.JSONObject;

/** Talks to the backend's local server (node/local-server.ts). */
final class Backend {

    private static final Pattern BLOB_ID = Pattern.compile("[0-9a-f]{64}");

    private Backend() {}

    /** Where the backend writes its port and token, new at every start. */
    static File infoFile(Context context) {
        return new File(context.getFilesDir(), "host.json");
    }

    private static HttpURLConnection connect(Context context, String path) throws IOException {
        try {
            JSONObject info = new JSONObject(new String(Files.readAllBytes(infoFile(context).toPath()), StandardCharsets.UTF_8));
            URL url = new URL("http", "127.0.0.1", info.getInt("port"), path);
            HttpURLConnection connection = (HttpURLConnection) url.openConnection();
            connection.setRequestProperty("X-RL-Token", info.getString("token"));
            connection.setConnectTimeout(3_000);
            connection.setReadTimeout(40_000);
            connection.setUseCaches(false);
            return connection;
        } catch (JSONException err) {
            throw new IOException(err);
        }
    }

    /** What the backend is doing; waits for a change when it is still at {@code since}. */
    static JSONObject status(Context context, int since) throws IOException {
        HttpURLConnection connection = connect(context, "/status?since=" + since);
        try (java.io.InputStream input = connection.getInputStream(); java.util.Scanner text = new java.util.Scanner(input, "UTF-8")) {
            return new JSONObject(text.useDelimiter("\\A").next());
        } catch (JSONException err) {
            throw new IOException(err);
        } finally {
            connection.disconnect();
        }
    }

    /** A stored image or clip, for a page's request; {@code range} lets a video seek. */
    static WebResourceResponse blob(Context context, String id, String range) {
        if (id == null || !BLOB_ID.matcher(id).matches()) return empty(404, "Not Found");
        try {
            HttpURLConnection connection = connect(context, "/blob/" + id);
            if (range != null) connection.setRequestProperty("Range", range);
            int code = connection.getResponseCode();
            if (code != 200 && code != 206) {
                connection.disconnect();
                return empty(code == 416 ? 416 : 404, "Not available");
            }
            Map<String, String> headers = new HashMap<>();
            for (Map.Entry<String, List<String>> header : connection.getHeaderFields().entrySet()) {
                String name = header.getKey();
                if (name != null && name.matches("(?i)content-range|content-length|accept-ranges|cache-control")) {
                    headers.put(name, header.getValue().get(0));
                }
            }
            headers.put("X-Content-Type-Options", "nosniff");
            return new WebResourceResponse(
                connection.getContentType(), null, code, code == 206 ? "Partial Content" : "OK", headers, connection.getInputStream()
            );
        } catch (IOException err) {
            return empty(503, "Unavailable");
        }
    }

    static WebResourceResponse empty(int code, String reason) {
        return new WebResourceResponse("text/plain", "utf-8", code, reason, new HashMap<>(), new ByteArrayInputStream(new byte[0]));
    }
}
