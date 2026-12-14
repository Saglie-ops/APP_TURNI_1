# App Turni Condivisa + Bot WhatsApp AI + Build Android APK

Pacchetto completo v2 pronto per:
1. **Backend Node.js + Gemini AI + WhatsApp Webhook** (`server.js`)
2. **Database PostgreSQL Realtime** (`schema.sql`)
3. **App Mobile installabile su Android (PWA + WebAPK)** (`public/manifest.json`, `public/sw.js`, icone PNG incluse)
4. **Compilazione automatica del file `.apk` nel cloud** tramite Capacitor + GitHub Actions (`.github/workflows/build-apk.yml`)

---

## Come ottenere subito l'App su Android

### Opzione A: Installazione diretta / PWABuilder (Zero codice Android)
1. Configura `SUPABASE_URL` e `SUPABASE_ANON_KEY` in `public/index.html`.
2. Pubblica il progetto su un host HTTPS (es. Render, Railway o Vercel).
3. Apri l'indirizzo su **Chrome Android** e premi il pulsante **"Installa"** che appare in alto: Android installa subito l'app con icona nel menu e apertura a schermo intero.
4. Se vuoi il file `.apk` da inviare su WhatsApp, incolla l'URL pubblicato su **[PWABuilder.com](https://www.pwabuilder.com)** → *Package for Stores* → *Android* → scarica `.apk`.

### Opzione B: Compilazione automatica `.apk` con GitHub Actions (Senza Android Studio)
1. Inserisci `SUPABASE_URL` e `SUPABASE_ANON_KEY` in `public/index.html`.
2. Carica questa cartella in un repository su **GitHub** (ramo `main`).
3. Vai nella scheda **Actions** del repository GitHub → apri il workflow **Build Android APK** (parte automaticamente ad ogni push).
4. Al termine della build (circa 2 minuti), scarica lo ZIP **`turni-team-android-apk`** dalla sezione *Artifacts* in fondo alla pagina: dentro troverai **`app-debug.apk`** pronto da installare sugli smartphone del team.
