package com.redledger.app;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.webkit.MimeTypeMap;
import androidx.activity.result.ActivityResult;
import androidx.activity.result.PickVisualMediaRequest;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.FileProvider;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** What only Android can do for the page. The page's side of it is web/device.ts. */
@CapacitorPlugin(
    name = "RedLedgerHost",
    permissions = @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS })
)
public class HostPlugin extends Plugin {

    private static final long MAX_PICKED_BYTES = 256L * 1024 * 1024;
    private static final int MAX_PHOTOS = 20;

    /** Waits here until the page asks for it. Kept when Android makes the app's screen anew. */
    private static Shared shared;

    private final ExecutorService files = Executors.newSingleThreadExecutor();
    private HiddenPages pages;
    private boolean askedForNotifications = false;

    @Override
    public void load() {
        pages = new HiddenPages(getActivity());
    }

    @Override
    protected void handleOnDestroy() {
        pages.destroyAll();
        files.shutdown();
    }

    // ─── Shared from other apps ─────────────────────────────────────────────

    /** Also called for the intent the app was started with. */
    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        Shared arrived = Shared.from(getContext(), intent);
        if (arrived == null) return;
        shared = arrived;
        notifyListeners("shared", new JSObject());
    }

    @PluginMethod
    public void isShareWaiting(PluginCall call) {
        getActivity().runOnUiThread(() -> call.resolve(new JSObject().put("waiting", shared != null)));
    }

    @PluginMethod
    public void takeShared(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            Shared taken = shared;
            shared = null;
            if (taken == null) {
                call.resolve(new JSObject().put("paths", new JSArray()).put("failed", new JSArray()).put("text", ""));
                return;
            }
            inBackground(call, () -> {
                JSArray failed = new JSArray();
                if (taken.leftOut > 0) failed.put(taken.leftOut + " of the files (" + taken.files.size() + " at a time)");
                call.resolve(copyForChat(taken.files, failed).put("text", taken.text));
            });
        });
    }

    // ─── Files ──────────────────────────────────────────────────────────────

    @PluginMethod
    public void pickFiles(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*")
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, call.getBoolean("multiple", false));
        startActivityForResult(call, intent, "filesPicked");
    }

    /** Android's own photo picker, which shows the photos without giving the app access to them all. */
    @PluginMethod
    public void pickPhotos(PluginCall call) {
        PickVisualMediaRequest photos = new PickVisualMediaRequest.Builder()
            .setMediaType(ActivityResultContracts.PickVisualMedia.ImageOnly.INSTANCE)
            .build();
        call.getData().put("forChat", true);
        startActivityForResult(call, new ActivityResultContracts.PickMultipleVisualMedia(MAX_PHOTOS).createIntent(getContext(), photos), "filesPicked");
    }

    @ActivityCallback
    private void filesPicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        List<Uri> picked = new ArrayList<>();
        Intent data = result.getData();
        if (result.getResultCode() == Activity.RESULT_OK && data != null) {
            ClipData several = data.getClipData();
            if (several != null) {
                for (int index = 0; index < several.getItemCount(); index++) picked.add(several.getItemAt(index).getUri());
            } else if (data.getData() != null) {
                picked.add(data.getData());
            }
        }
        inBackground(call, () -> {
            if (call.getBoolean("forChat", false)) {
                call.resolve(copyForChat(picked, new JSArray()));
                return;
            }
            JSArray paths = new JSArray();
            for (Uri uri : picked) paths.put(copyIn(uri).getAbsolutePath());
            call.resolve(new JSObject().put("paths", paths).put("failed", new JSArray()));
        });
    }

    /** The phone's camera app takes the picture, so this app needs no camera permission. */
    @PluginMethod
    public void takePhoto(PluginCall call) {
        File folder = new File(getContext().getCacheDir(), "camera");
        folder.mkdirs();
        File photo = new File(folder, "photo-" + new SimpleDateFormat("yyyy-MM-dd-HHmmss", Locale.ROOT).format(new Date()) + ".jpg");
        Uri target = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", photo);
        Intent intent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE)
            .putExtra(MediaStore.EXTRA_OUTPUT, target)
            .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
        intent.setClipData(ClipData.newRawUri(null, target));
        call.getData().put("photo", photo.getAbsolutePath());
        try {
            startActivityForResult(call, intent, "photoTaken");
        } catch (ActivityNotFoundException err) {
            call.reject("No camera app was found on this phone");
        }
    }

    @ActivityCallback
    private void photoTaken(PluginCall call, ActivityResult result) {
        if (call == null) return;
        File photo = new File(call.getString("photo", ""));
        inBackground(call, () -> {
            JSArray paths = new JSArray();
            if (result.getResultCode() == Activity.RESULT_OK && photo.length() > 0) {
                File file = new File(importFolder(), photo.getName());
                Files.move(photo.toPath(), file.toPath());
                paths.put(Photos.ready(file).getAbsolutePath());
            } else {
                Files.deleteIfExists(photo.toPath());
            }
            call.resolve(new JSObject().put("paths", paths).put("failed", new JSArray()));
        });
    }

    /** Copies files in for the chat, with photos made ready to send. One that fails doesn't stop the others. */
    private JSObject copyForChat(List<Uri> uris, JSArray failed) {
        JSArray paths = new JSArray();
        for (Uri uri : uris) {
            try {
                paths.put(Photos.ready(copyIn(uri)).getAbsolutePath());
            } catch (IOException | RuntimeException err) {
                failed.put(err.getMessage() == null ? "a file (could not be read)" : "a file (" + err.getMessage() + ")");
            }
        }
        return new JSObject().put("paths", paths).put("failed", failed);
    }

    /** A folder of its own for each file, so names are kept. */
    private File importFolder() throws IOException {
        File folder = new File(getContext().getCacheDir(), "imports/" + UUID.randomUUID());
        if (!folder.mkdirs()) throw new IOException("No room for the file");
        return folder;
    }

    /** Copies a picked or shared file into the app's cache. */
    private File copyIn(Uri uri) throws IOException {
        File file = new File(importFolder(), pickedName(uri));
        try (InputStream input = getContext().getContentResolver().openInputStream(uri); OutputStream output = Files.newOutputStream(file.toPath())) {
            if (input == null) throw new IOException("The file could not be opened");
            byte[] buffer = new byte[64 * 1024];
            long total = 0;
            for (int count; (count = input.read(buffer)) > 0; ) {
                total += count;
                if (total > MAX_PICKED_BYTES) throw new IOException(file.getName() + " is too large");
                output.write(buffer, 0, count);
            }
        } catch (SecurityException err) {
            throw new IOException("Android did not allow the file to be read");
        }
        return file;
    }

    private String pickedName(Uri uri) {
        String name = null;
        try (Cursor cursor = getContext().getContentResolver().query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) name = cursor.getString(0);
        }
        // Another app chose this name: a plain file name only, never a path.
        name = name == null ? "" : name.replaceAll("[\\p{Cntrl}<>:\"/\\\\|?*]", "_").replaceAll("^\\.+", "").trim();
        if (name.length() > 120) name = name.substring(name.length() - 120);
        if (name.isEmpty()) name = "file";
        if (name.indexOf('.') < 0) {
            // What the file is goes by its name's ending, which some apps leave off.
            String extension = MimeTypeMap.getSingleton().getExtensionFromMimeType(getContext().getContentResolver().getType(uri));
            if (extension != null) name += "." + extension;
        }
        return name;
    }

    @PluginMethod
    public void saveFile(PluginCall call) {
        if (ownFile(call) == null) return;
        String name = call.getString("name", "file");
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(typeOf(name))
            .putExtra(Intent.EXTRA_TITLE, name);
        startActivityForResult(call, intent, "placeChosen");
    }

    @ActivityCallback
    private void placeChosen(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Uri target = result.getResultCode() == Activity.RESULT_OK && result.getData() != null ? result.getData().getData() : null;
        if (target == null) {
            call.resolve(new JSObject().put("saved", false));
            return;
        }
        File file = ownFile(call);
        if (file == null) return;
        inBackground(call, () -> {
            try (OutputStream output = getContext().getContentResolver().openOutputStream(target, "wt")) {
                if (output == null) throw new IOException("The file could not be saved there");
                Files.copy(file.toPath(), output);
            }
            call.resolve(new JSObject().put("saved", true));
        });
    }

    @PluginMethod
    public void shareFile(PluginCall call) {
        File file = ownFile(call);
        if (file == null) return;
        try {
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
            Intent send = new Intent(Intent.ACTION_SEND)
                .setType(typeOf(file.getName()))
                .putExtra(Intent.EXTRA_STREAM, uri)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            send.setClipData(ClipData.newRawUri(null, uri));
            getActivity().startActivity(Intent.createChooser(send, null));
            call.resolve();
        } catch (IllegalArgumentException err) {
            call.reject("Only files in a workspace can be shared");
        }
    }

    @PluginMethod
    public void copyImage(PluginCall call) {
        File file = ownFile(call);
        if (file == null) return;
        Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
        ClipData clip = new ClipData("Image", new String[] { typeOf(file.getName()) }, new ClipData.Item(uri));
        getContext().getSystemService(ClipboardManager.class).setPrimaryClip(clip);
        call.resolve();
    }

    /** The file a call names, which must be one of the app's own; rejects the call and returns null if not. */
    private File ownFile(PluginCall call) {
        try {
            File file = new File(call.getString("path", "")).getCanonicalFile();
            for (File root : new File[] { getContext().getCacheDir(), new File(getContext().getFilesDir(), "workspaces") }) {
                if (file.toPath().startsWith(root.getCanonicalFile().toPath())) return file;
            }
        } catch (IOException err) {
            // Rejected below.
        }
        call.reject("Not one of the app's files");
        return null;
    }

    private static String typeOf(String name) {
        int dot = name.lastIndexOf('.');
        String type = dot < 0 ? null : MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substring(dot + 1).toLowerCase(Locale.ROOT));
        return type == null ? "application/octet-stream" : type;
    }

    private interface Work {
        void run() throws IOException;
    }

    private void inBackground(PluginCall call, Work work) {
        files.execute(() -> {
            try {
                work.run();
            } catch (IOException | RuntimeException err) {
                call.reject(err.getMessage() == null ? "The file could not be used" : err.getMessage());
            }
        });
    }

    // ─── The phone ──────────────────────────────────────────────────────────

    @PluginMethod
    public void openUrl(PluginCall call) {
        Uri url = Uri.parse(call.getString("url", ""));
        String scheme = url.getScheme();
        if (!"https".equals(scheme) && !"http".equals(scheme) && !"mailto".equals(scheme)) {
            call.reject("Only web and mail links can be opened");
            return;
        }
        try {
            getActivity().startActivity(new Intent(Intent.ACTION_VIEW, url));
            call.resolve();
        } catch (ActivityNotFoundException err) {
            call.reject("No app on this phone opens this link");
        }
    }

    @PluginMethod
    public void setTheme(PluginCall call) {
        boolean dark = call.getBoolean("dark", false);
        getActivity().runOnUiThread(() -> {
            getActivity().getWindow().getDecorView().setBackgroundColor(Color.parseColor(dark ? "#1F1A19" : "#FDFCF8"));
            WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(getActivity().getWindow(), getActivity().getWindow().getDecorView());
            bars.setAppearanceLightStatusBars(!dark);
            bars.setAppearanceLightNavigationBars(!dark);
            call.resolve();
        });
    }

    @PluginMethod
    public void keepAlive(PluginCall call) {
        try {
            ReplyService.start(getContext());
        } catch (IllegalStateException err) {
            // Started from the background, which Android doesn't allow; the reply runs as long as it can.
            call.reject("Android did not allow background work now");
            return;
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || askedForNotifications || getPermissionState("notifications") == PermissionState.GRANTED) {
            call.resolve();
            return;
        }
        askedForNotifications = true;
        requestPermissionForAlias("notifications", call, "notificationsAnswered");
    }

    @PermissionCallback
    private void notificationsAnswered(PluginCall call) {
        call.resolve();
    }

    // ─── Hidden pages ───────────────────────────────────────────────────────

    @PluginMethod
    public void renderCreate(PluginCall call) {
        onPage(call, () -> {
            pages.create(call.getString("id"), call.getInt("width", 800), call.getInt("height", 600), call.getBoolean("javascript", true));
            call.resolve();
        });
    }

    @PluginMethod
    public void renderLoad(PluginCall call) {
        String blobId = call.getString("blobId");
        String html = blobId == null ? readText(call) : "";
        if (html == null) return;
        onPage(call, () -> pages.load(call.getString("id"), html, blobId, (value, error) -> finish(call, null, error)));
    }

    @PluginMethod
    public void renderExec(PluginCall call) {
        String code = readText(call);
        if (code == null) return;
        onPage(call, () -> pages.run(call.getString("id"), code, call.getBoolean("expression", false), (value, error) -> finish(call, value, error)));
    }

    @PluginMethod
    public void renderPdf(PluginCall call) {
        File file = ownFile(call);
        if (file == null) return;
        onPage(call, () -> pages.pdf(call.getString("id"), file, (value, error) -> finish(call, null, error)));
    }

    @PluginMethod
    public void renderDestroy(PluginCall call) {
        onPage(call, () -> {
            pages.destroy(call.getString("id"));
            call.resolve();
        });
    }

    private void onPage(PluginCall call, Runnable work) {
        getActivity().runOnUiThread(() -> {
            try {
                work.run();
            } catch (RuntimeException err) {
                call.reject("The hidden page failed: " + err.getMessage());
            }
        });
    }

    private static void finish(PluginCall call, String json, String error) {
        if (error != null) call.reject(error);
        else call.resolve(json == null ? new JSObject() : new JSObject().put("json", json));
    }

    private String readText(PluginCall call) {
        File file = ownFile(call);
        if (file == null) return null;
        try {
            return new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8);
        } catch (IOException err) {
            call.reject("The hidden page's content could not be read");
            return null;
        }
    }
}
