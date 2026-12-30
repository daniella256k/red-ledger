package com.redledger.app;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorSpace;
import android.graphics.ImageDecoder;
import android.os.Build;
import android.util.Log;
import androidx.annotation.RequiresApi;
import java.io.File;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.Locale;

/**
 * Makes photos ready to send. Models take PNG, JPEG, WebP and GIF, up to a
 * size; phones save HEIC, and pictures larger than that. Only those that need
 * it are changed, so screenshots keep their small text sharp.
 */
final class Photos {

    /** Some servers stop at 5 MB of base64, which is this many bytes. */
    private static final long MAX_BYTES = 5L * 1024 * 1024 / 4 * 3;
    /** Servers refuse pictures of more than 8000 pixels on a side. */
    private static final int MAX_SIDE = 7900;
    /** Far more than models look at, and little enough to hold in memory. */
    private static final double MAX_PIXELS = 16_000_000;
    private static final int QUALITY = 90;

    private Photos() {}

    /** The file itself, or what replaced it. A file that isn't a picture is left alone. */
    static File ready(File file) throws IOException {
        BitmapFactory.Options about = new BitmapFactory.Options();
        about.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(file.getPath(), about);
        if (about.outMimeType == null) return file;

        String extension = sendableExtension(about.outMimeType);
        boolean fits = file.length() <= MAX_BYTES && Math.max(about.outWidth, about.outHeight) <= MAX_SIDE;
        // A smaller copy of a GIF would no longer move.
        if (extension != null && (fits || extension.equals("gif"))) return named(file, extension);
        // Older versions of Android can't read HEIC, or turn a photo the right way up.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return file;
        try {
            return shrink(file);
        } catch (IOException | RuntimeException | OutOfMemoryError err) {
            Log.w("RedLedger", "A photo could not be converted", err);
            return file;
        }
    }

    private static String sendableExtension(String type) {
        switch (type) {
            case "image/jpeg": return "jpg";
            case "image/png": return "png";
            case "image/webp": return "webp";
            case "image/gif": return "gif";
            default: return null;
        }
    }

    /** The backend goes by the name, so one that says something else than the content is corrected. */
    private static File named(File file, String extension) throws IOException {
        String name = file.getName().toLowerCase(Locale.ROOT);
        if (name.endsWith("." + extension) || (extension.equals("jpg") && name.endsWith(".jpeg"))) return file;
        File renamed = withExtension(file, extension);
        Files.move(file.toPath(), renamed.toPath(), StandardCopyOption.REPLACE_EXISTING);
        return renamed;
    }

    private static File withExtension(File file, String extension) {
        String name = file.getName();
        int dot = name.lastIndexOf('.');
        return new File(file.getParentFile(), (dot > 0 ? name.substring(0, dot) : name) + "." + extension);
    }

    @RequiresApi(Build.VERSION_CODES.P)
    private static File shrink(File file) throws IOException {
        File smaller = new File(file.getParentFile(), "smaller.tmp");
        double limit = 1;
        do {
            Bitmap bitmap = decode(file, limit);
            try (OutputStream output = Files.newOutputStream(smaller.toPath())) {
                if (!bitmap.compress(Bitmap.CompressFormat.JPEG, QUALITY, output)) throw new IOException("The photo could not be saved");
            } finally {
                bitmap.recycle();
            }
            limit *= 0.7;
        } while (smaller.length() > MAX_BYTES && limit > 0.2);
        File target = withExtension(file, "jpg");
        Files.delete(file.toPath());
        Files.move(smaller.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
        return target;
    }

    /** The picture the right way up, at most {@code limit} of the largest size that is sent. */
    @RequiresApi(Build.VERSION_CODES.P)
    private static Bitmap decode(File file, double limit) throws IOException {
        Bitmap bitmap = ImageDecoder.decodeBitmap(ImageDecoder.createSource(file), (decoder, info, source) -> {
            int width = info.getSize().getWidth();
            int height = info.getSize().getHeight();
            double most = Math.min((double) MAX_SIDE / Math.max(width, height), Math.sqrt(MAX_PIXELS / ((double) width * height)));
            double scale = Math.min(1, most) * limit;
            decoder.setTargetSize(Math.max(1, (int) (width * scale)), Math.max(1, (int) (height * scale)));
            decoder.setTargetColorSpace(ColorSpace.get(ColorSpace.Named.SRGB));
            decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
        });
        if (!bitmap.hasAlpha()) return bitmap;
        // JPEG has no transparency, and would show it as black.
        Bitmap filled = Bitmap.createBitmap(bitmap.getWidth(), bitmap.getHeight(), Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(filled);
        canvas.drawColor(Color.WHITE);
        canvas.drawBitmap(bitmap, 0, 0, null);
        bitmap.recycle();
        return filled;
    }
}
