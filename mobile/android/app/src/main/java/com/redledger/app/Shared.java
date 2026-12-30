package com.redledger.app;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import androidx.core.content.IntentCompat;
import java.util.ArrayList;
import java.util.List;

/**
 * What another app sent through Android's share screen. Any app can send
 * anything here, so only text and files that other apps hand over count.
 */
final class Shared {

    private static final int MAX_FILES = 20;
    private static final int MAX_TEXT = 200_000;

    final List<Uri> files = new ArrayList<>();
    /** How many files over the limit were left out. */
    int leftOut = 0;
    String text = "";

    private Shared() {}

    /** Null when the intent isn't a share, or is an old one: reopening the app from its recent apps repeats it. */
    static Shared from(Context context, Intent intent) {
        String action = intent.getAction();
        boolean several = Intent.ACTION_SEND_MULTIPLE.equals(action);
        if (!several && !Intent.ACTION_SEND.equals(action)) return null;
        if ((intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return null;
        Shared shared = new Shared();
        try {
            if (several) {
                List<Uri> uris = IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri.class);
                if (uris != null) for (Uri uri : uris) shared.add(context, uri);
            } else {
                shared.add(context, IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri.class));
            }
            shared.text = textOf(intent, shared.files.isEmpty());
        } catch (RuntimeException err) {
            // Extras of another kind than they should be.
            return null;
        }
        return shared.files.isEmpty() && shared.text.isEmpty() ? null : shared;
    }

    private void add(Context context, Uri uri) {
        if (uri == null || !"content".equals(uri.getScheme())) return;
        // The app's own files are not another app's to share. A user number may stand before the name.
        String owner = uri.getAuthority();
        if (owner == null || owner.substring(owner.lastIndexOf('@') + 1).startsWith(context.getPackageName())) return;
        if (files.size() < MAX_FILES) files.add(uri);
        else leftOut++;
    }

    /** The text, under its title when it is shared by itself: browsers send a page's name that way. */
    private static String textOf(Intent intent, boolean alone) {
        CharSequence body = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
        String text = body == null ? "" : body.toString().trim();
        String title = alone ? intent.getStringExtra(Intent.EXTRA_SUBJECT) : null;
        if (title != null && !title.trim().isEmpty() && !text.contains(title.trim())) text = (title.trim() + "\n" + text).trim();
        return text.length() > MAX_TEXT ? text.substring(0, MAX_TEXT) : text;
    }
}
