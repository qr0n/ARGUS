// One-time move of data from the old web-served folder (backend/dataset/) into
// private storage (backend/data/). Runs at startup; does nothing once done.
// Files are moved, not copied, so no stray copies of face photos are left behind.
// Photos are re-saved without embedded metadata, like new uploads.

import fs from 'fs';
import path from 'path';
import { IMAGE_EXT, isValidStoredName, sniffImageExt, subjectToBase } from './faces.js';
import { stripImageMetadata } from './stripMetadata.js';

// Store one legacy photo the way a new upload would be: checked to really be an
// image, embedded metadata (GPS, device details) removed, and under a name the
// photo store accepts (old servers allowed names like "_Jane_Doe.jpg", which
// would otherwise be invisible and undeletable). Returns the stored name, or
// null if the file isn't a usable image.
function importPhoto(from, name, facesDir) {
    const buf = fs.readFileSync(from);
    const ext = sniffImageExt(buf);
    if (!ext) return null;
    let clean;
    try {
        clean = stripImageMetadata(buf, ext);
    } catch {
        return null;
    }
    const stem = name.replace(IMAGE_EXT, '');
    const validAsIs = isValidStoredName(`${stem}${ext}`);
    // Same name already in storage: most likely moved by an earlier, interrupted
    // run. Leave it for review rather than adding a duplicate.
    if (validAsIs && fs.existsSync(path.join(facesDir, `${stem}${ext}`))) return null;
    const base = validAsIs ? stem : subjectToBase(stem);
    if (!base) return null;
    for (let i = 1; i < 1000; i++) {
        const stored = `${i === 1 ? base : `${base}_${i}`}${ext}`;
        try {
            fs.writeFileSync(path.join(facesDir, stored), clean, { flag: 'wx' }); // never overwrite
            return stored;
        } catch (e) {
            if (e.code !== 'EEXIST') throw e;
        }
    }
    return null;
}

export function migrateLegacyDataset(legacyDir, dataDir) {
    if (!fs.existsSync(legacyDir)) return;

    const facesDir = path.join(dataDir, 'faces');
    fs.mkdirSync(facesDir, { recursive: true });

    const moved = [];
    const skipped = [];
    for (const name of fs.readdirSync(legacyDir)) {
        const from = path.join(legacyDir, name);
        if (!fs.statSync(from).isFile()) { skipped.push(name); continue; }

        if (IMAGE_EXT.test(name)) {
            const stored = importPhoto(from, name, facesDir);
            if (!stored) { skipped.push(name); continue; }
            fs.unlinkSync(from);
            moved.push(stored === name ? name : `${name} -> ${stored}`);
            continue;
        }

        const to = name === 'logs.json' ? path.join(dataDir, 'logs.json') : null;
        if (!to || fs.existsSync(to)) { skipped.push(name); continue; }
        fs.renameSync(from, to);
        moved.push(name);
    }

    if (moved.length) {
        console.log(`📦 Moved ${moved.length} file(s) from ${legacyDir} into private storage at ${dataDir}`);
        const renamed = moved.filter(m => m.includes(' -> '));
        if (renamed.length) console.log(`   Renamed to fit the photo naming rules: ${renamed.join(', ')}`);
    }
    if (skipped.length) {
        console.warn(`⚠️  Left in ${legacyDir} (already present in private storage or not recognised): ${skipped.join(', ')}`);
        console.warn('   Review and delete that folder by hand once you are sure nothing is needed.');
    } else {
        fs.rmSync(legacyDir, { recursive: true, force: true });
    }
}
