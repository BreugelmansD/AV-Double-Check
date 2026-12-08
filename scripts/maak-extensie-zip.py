#!/usr/bin/env python3
"""Maakt downloads/AV-Double-Check-extensie.zip van de map chrome-extensie/.

Gebruik:  python3 scripts/maak-extensie-zip.py

Eerst worden engine.js, firebaseConfig.js en seedProducts.js uit src/ naar de
extensie gekopieerd (de extensie gebruikt dezelfde controlelogica als de app),
daarna wordt de zip gemaakt. De zip wordt in de app aangeboden op de tab
"Extensie" en door scripts/maak-blue-moon-app.py in het Blue Moon Apps-pakket
ingebouwd. Draai dit na elke wijziging aan de extensie of aan die 3 bestanden.
"""
import os, shutil, zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXT = os.path.join(ROOT, "chrome-extensie")
OUT = os.path.join(ROOT, "downloads", "AV-Double-Check-extensie.zip")


def build():
    for f in ("engine.js", "firebaseConfig.js", "seedProducts.js"):
        shutil.copyfile(os.path.join(ROOT, "src", f), os.path.join(EXT, f))
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED) as z:
        for folder, dirs, files in os.walk(EXT):
            dirs[:] = sorted(d for d in dirs if not d.startswith("."))
            for name in sorted(files):
                if name.startswith("."):
                    continue
                path = os.path.join(folder, name)
                rel = os.path.relpath(path, EXT).replace(os.sep, "/")
                info = zipfile.ZipInfo(f"chrome-extensie/{rel}", date_time=(2026, 1, 1, 0, 0, 0))  # vaste datum: geen nutteloze git-wijzigingen
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o644 << 16
                z.writestr(info, open(path, "rb").read())
    return OUT


if __name__ == "__main__":
    out = build()
    print(f"klaar: {out} ({os.path.getsize(out) // 1024} kB)")
