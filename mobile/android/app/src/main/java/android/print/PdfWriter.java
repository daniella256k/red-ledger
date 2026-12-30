package android.print;

import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.ParcelFileDescriptor;
import java.io.File;
import java.io.IOException;

/**
 * Prints to a file without Android's print screen. In this package because
 * the two callback classes can only be extended from it.
 */
public final class PdfWriter {

    public interface Done {
        void finished(String error);
    }

    private PdfWriter() {}

    public static void write(PrintDocumentAdapter adapter, PrintAttributes attributes, File file, Done done) {
        adapter.onStart();
        adapter.onLayout(null, attributes, new CancellationSignal(), new PrintDocumentAdapter.LayoutResultCallback() {
            @Override
            public void onLayoutFinished(PrintDocumentInfo info, boolean changed) {
                ParcelFileDescriptor output;
                try {
                    output = ParcelFileDescriptor.open(
                        file, ParcelFileDescriptor.MODE_READ_WRITE | ParcelFileDescriptor.MODE_CREATE | ParcelFileDescriptor.MODE_TRUNCATE
                    );
                } catch (IOException err) {
                    adapter.onFinish();
                    done.finished(err.getMessage());
                    return;
                }
                adapter.onWrite(new PageRange[] { PageRange.ALL_PAGES }, output, new CancellationSignal(), new PrintDocumentAdapter.WriteResultCallback() {
                    @Override
                    public void onWriteFinished(PageRange[] pages) {
                        close(null);
                    }

                    @Override
                    public void onWriteFailed(CharSequence error) {
                        close(error == null ? "The PDF could not be written" : error.toString());
                    }

                    private void close(String error) {
                        try {
                            output.close();
                        } catch (IOException ignored) {
                            // The backend reads the file next and reports a broken one.
                        }
                        adapter.onFinish();
                        done.finished(error);
                    }
                });
            }

            @Override
            public void onLayoutFailed(CharSequence error) {
                adapter.onFinish();
                done.finished(error == null ? "The PDF could not be laid out" : error.toString());
            }
        }, new Bundle());
    }
}
