package com.redledger.app;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.util.Log;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.file.Files;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * The key API keys are encrypted with. It is random, made on first use, and
 * saved only encrypted by a second key that never leaves Android's keystore
 * hardware. The backend needs the key itself because it encrypts and decrypts
 * without waiting, which the keystore can't do from there.
 */
final class KeyVault {

    private static final String STORE = "AndroidKeyStore";
    private static final String ALIAS = "red-ledger-master";
    private static final String CIPHER = "AES/GCM/NoPadding";
    private static final int IV_BYTES = 12;

    private KeyVault() {}

    /** The key as Base64, or null when the keystore won't give it; saved keys are then left as they are. */
    static String masterKey(Context context) {
        File file = new File(context.getFilesDir(), "master-key.bin");
        try {
            byte[] key = file.exists() ? open(Files.readAllBytes(file.toPath())) : create(file);
            return Base64.encodeToString(key, Base64.NO_WRAP);
        } catch (Exception err) {
            Log.e("RedLedger", "The keystore could not open the app's key", err);
            return null;
        }
    }

    private static byte[] create(File file) throws Exception {
        byte[] key = new byte[32];
        new SecureRandom().nextBytes(key);
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE);
        generator.init(
            new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        );
        Cipher cipher = Cipher.getInstance(CIPHER);
        cipher.init(Cipher.ENCRYPT_MODE, generator.generateKey());
        byte[] body = cipher.doFinal(key);
        // Written whole or not at all: half a file would lock the saved keys away.
        File temporary = new File(file.getPath() + ".new");
        try (FileOutputStream output = new FileOutputStream(temporary)) {
            output.write(cipher.getIV());
            output.write(body);
            output.getFD().sync();
        }
        if (!temporary.renameTo(file)) throw new IllegalStateException("Could not save the app's key");
        return key;
    }

    private static byte[] open(byte[] saved) throws Exception {
        KeyStore store = KeyStore.getInstance(STORE);
        store.load(null);
        SecretKey wrapper = (SecretKey) store.getKey(ALIAS, null);
        if (wrapper == null) throw new IllegalStateException("The keystore key is gone");
        Cipher cipher = Cipher.getInstance(CIPHER);
        cipher.init(Cipher.DECRYPT_MODE, wrapper, new GCMParameterSpec(128, saved, 0, IV_BYTES));
        return cipher.doFinal(Arrays.copyOfRange(saved, IV_BYTES, saved.length));
    }
}
