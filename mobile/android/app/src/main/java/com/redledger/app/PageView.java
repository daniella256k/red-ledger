package com.redledger.app;

import android.content.Context;
import android.util.AttributeSet;
import android.view.View;
import com.getcapacitor.CapacitorWebView;
import java.lang.ref.WeakReference;

/**
 * The app's page. Android stops a page about a minute after it leaves the
 * screen, and diagrams, drawings and PDFs are asked for through it, so while
 * a reply is running the page isn't told that it is hidden. Main thread only.
 */
public class PageView extends CapacitorWebView {

    private static boolean replying = false;
    private static WeakReference<PageView> current = new WeakReference<>(null);

    /** What Android last said, whether or not the page was told. */
    private int visibility = View.GONE;

    public PageView(Context context, AttributeSet attrs) {
        super(context, attrs);
        current = new WeakReference<>(this);
    }

    /** Called as the background service starts and ends its work. */
    static void setReplying(boolean value) {
        if (replying == value) return;
        replying = value;
        PageView page = current.get();
        if (page != null && page.isAttachedToWindow()) page.tell();
    }

    @Override
    protected void onWindowVisibilityChanged(int visibility) {
        this.visibility = visibility;
        tell();
    }

    private void tell() {
        super.onWindowVisibilityChanged(replying ? View.VISIBLE : visibility);
    }
}
