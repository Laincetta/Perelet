package app.contactdesk.exporter;

import android.Manifest;
import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.AssetFileDescriptor;
import android.database.Cursor;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.ContactsContract.Contacts;
import android.view.Gravity;
import android.view.WindowManager;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;

public final class MainActivity extends Activity {
    private static final Pattern REQUEST = Pattern.compile("[0-9a-f]{32}");
    private static final Pattern EXPORT_FILE =
        Pattern.compile("contact-[0-9a-f]{32}\\.(?:vcf|error)(?:\\.tmp)?");
    private static final int REQUEST_CONTACTS = 81;
    private static final int BATCH_SIZE = 24;
    private static final long FILE_LIFETIME = 60 * 60 * 1000L;
    private static final byte[] NEWLINE = { 13, 10 };
    private final Handler handler = new Handler(Looper.getMainLooper());
    private TextView heading;
    private TextView description;
    private String currentRequest;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        createScreen();
        receiveRequest(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        receiveRequest(intent);
    }

    private void createScreen() {
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().setStatusBarColor(Color.rgb(26, 50, 42));
        getWindow().setNavigationBarColor(Color.rgb(26, 50, 42));
        LinearLayout layout = new LinearLayout(this);
        layout.setBackgroundColor(Color.rgb(26, 50, 42));
        layout.setGravity(Gravity.CENTER_VERTICAL);
        layout.setOrientation(LinearLayout.VERTICAL);
        int padding = Math.round(34 * getResources().getDisplayMetrics().density);
        layout.setPadding(padding, padding, padding, padding);

        heading = new TextView(this);
        heading.setTextColor(Color.WHITE);
        heading.setTextSize(34);
        heading.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        layout.addView(heading);

        description = new TextView(this);
        description.setTextColor(Color.rgb(204, 221, 212));
        description.setTextSize(16);
        description.setPadding(0, padding / 3, 0, 0);
        layout.addView(description);
        setContentView(layout);
    }

    private void receiveRequest(Intent intent) {
        String request = intent == null ? null : intent.getStringExtra("request");
        if (request == null || !REQUEST.matcher(request).matches()) {
            updateScreen("Перелёт", "Запустите чтение контактов в приложении на компьютере.");
            return;
        }
        if (currentRequest != null) {
            if (!currentRequest.equals(request)) {
                new Thread(() -> writeError(request, "EXPORT_BUSY"), "contact-response").start();
            }
            return;
        }
        currentRequest = request;
        if (checkSelfPermission(Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED) {
            startExport(request);
        } else {
            updateScreen("Доступ к контактам", "Выберите «Разрешить», чтобы прочитать контакты для переноса по USB.");
            requestPermissions(new String[] { Manifest.permission.READ_CONTACTS }, REQUEST_CONTACTS);
        }
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code != REQUEST_CONTACTS || currentRequest == null) return;
        String request = currentRequest;
        if (results.length == 1 && results[0] == PackageManager.PERMISSION_GRANTED) {
            startExport(request);
        } else {
            new Thread(() -> writeError(request, "PERMISSION_DENIED"), "contact-response").start();
            complete(request, "Доступ не выдан", "Разрешите чтение контактов, чтобы продолжить перенос.");
        }
    }

    private void startExport(String request) {
        updateScreen("Читаем контакты", "Оставьте телефон подключённым к компьютеру.");
        new Thread(() -> {
            removeExpiredExports();
            try {
                int count = exportContacts(request);
                if (count == 0) writeError(request, "EMPTY_CONTACTS");
                complete(request, "Контакты готовы", "Записей для передачи по USB: " + count);
            } catch (SecurityException denied) {
                writeError(request, "PERMISSION_DENIED");
                complete(request, "Доступ не выдан", "Проверьте разрешение на чтение контактов.");
            } catch (IOException | RuntimeException error) {
                writeError(request, "EXPORT_FAILED");
                complete(request, "Чтение прервано", "Повторите перенос с компьютера.");
            }
        }, "contact-export").start();
    }

    private int exportContacts(String request) throws IOException {
        ContentResolver resolver = getContentResolver();
        List<String> keys = new ArrayList<>();
        try (Cursor cursor = resolver.query(
            Contacts.CONTENT_URI,
            new String[] { Contacts.LOOKUP_KEY },
            null, null, Contacts._ID + " ASC"
        )) {
            if (cursor == null) throw new IOException("Contacts provider unavailable");
            while (cursor.moveToNext()) {
                String key = cursor.getString(0);
                if (key == null || key.isEmpty()) throw new IOException("Missing contact key");
                keys.add(key);
            }
        }
        if (keys.isEmpty()) return 0;

        File result = resultFile(request, "vcf");
        File temporary = new File(result.getPath() + ".tmp");
        try {
            try (FileOutputStream stream = new FileOutputStream(temporary)) {
                for (int first = 0; first < keys.size(); first += BATCH_SIZE) {
                    int last = Math.min(first + BATCH_SIZE, keys.size());
                    writeBatch(resolver, keys.subList(first, last), stream);
                }
                stream.getFD().sync();
            }
            if (!temporary.renameTo(result)) throw new IOException("Cannot publish export");
            return keys.size();
        } finally {
            temporary.delete();
        }
    }

    private static void writeBatch(ContentResolver resolver, List<String> keys, FileOutputStream out)
        throws IOException {
        if (keys.size() > 1) {
            Uri batch = Uri.withAppendedPath(
                Contacts.CONTENT_MULTI_VCARD_URI, Uri.encode(String.join(":", keys))
            );
            byte[] cards = null;
            try {
                cards = readCards(resolver, batch, keys.size());
            } catch (IOException | IllegalArgumentException unsupportedBatch) {
                // Some device providers only support the single-contact vCard endpoint.
            }
            if (cards != null) {
                out.write(cards);
                out.write(NEWLINE);
                return;
            }
        }
        for (String key : keys) {
            Uri contact = Uri.withAppendedPath(Contacts.CONTENT_VCARD_URI, key);
            out.write(readCards(resolver, contact, 1));
            out.write(NEWLINE);
        }
    }

    private static byte[] readCards(ContentResolver resolver, Uri uri, int expectedCount) throws IOException {
        try (AssetFileDescriptor descriptor = resolver.openAssetFileDescriptor(uri, "r")) {
            if (descriptor == null) throw new IOException("vCard unavailable");
            try (InputStream stream = descriptor.createInputStream();
                 BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                int started = 0;
                int ended = 0;
                ByteArrayOutputStream cards = new ByteArrayOutputStream();
                for (String line; (line = reader.readLine()) != null;) {
                    if ("BEGIN:VCARD".equalsIgnoreCase(line)) started++;
                    if ("END:VCARD".equalsIgnoreCase(line)) ended++;
                    if (ended > started || started > expectedCount || started - ended > 1) {
                        throw new IOException("Malformed contact vCard");
                    }
                    cards.write(line.getBytes(StandardCharsets.UTF_8));
                    cards.write(NEWLINE);
                }
                if (started != expectedCount || ended != expectedCount) {
                    throw new IOException("Contacts provider produced incomplete export");
                }
                return cards.toByteArray();
            }
        }
    }

    private void writeError(String request, String code) {
        File result = resultFile(request, "error");
        File temporary = new File(result.getPath() + ".tmp");
        try {
            try (FileOutputStream stream = new FileOutputStream(temporary)) {
                stream.write((code + "\n").getBytes(StandardCharsets.UTF_8));
            }
            temporary.renameTo(result);
        } catch (IOException ignored) {
            // The desktop times out when a device cannot write an export response.
        } finally {
            temporary.delete();
        }
    }

    private File resultFile(String request, String extension) {
        return new File(getFilesDir(), "contact-" + request + "." + extension);
    }

    private void removeExpiredExports() {
        File[] files = getFilesDir().listFiles();
        if (files == null) return;
        long cutoff = System.currentTimeMillis() - FILE_LIFETIME;
        for (File file : files) {
            if (EXPORT_FILE.matcher(file.getName()).matches() && file.lastModified() < cutoff) file.delete();
        }
    }

    private void complete(String request, String title, String detail) {
        handler.post(() -> {
            if (!request.equals(currentRequest) || isDestroyed()) return;
            currentRequest = null;
            updateScreen(title, detail);
            handler.postDelayed(() -> {
                if (currentRequest == null && !isDestroyed()) finish();
            }, 1_500);
        });
    }

    private void updateScreen(String title, String detail) {
        heading.setText(title);
        description.setText(detail);
    }
}
