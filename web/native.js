// Extras for the Android app (the same files wrapped with Capacitor; see capacitor.config.json).
// In a browser `isNative` is false and none of this is used.
//
// Inside the app the data already lives in the app's private storage, which Android keeps
// until the app is uninstalled. On top of that it writes a backup file to the phone's
// Documents/OpeningStudy folder, which survives even an uninstall, and exports and shares
// through Android instead of a browser download.

const cap = globalThis.Capacitor;
export const isNative = !!cap?.isNativePlatform?.();
const plugin = (name) => (isNative ? cap.Plugins?.[name] || cap.registerPlugin?.(name) : null);
const Filesystem = plugin('Filesystem');
const Share = plugin('Share');

export const FOLDER = 'OpeningStudy';
export const BACKUP_NAME = 'opening-study-autobackup.json';

// Android 9 and older ask once for storage access; newer versions let an app add files to
// Documents without asking.
async function ensurePermission() {
  try {
    const p = await Filesystem.checkPermissions();
    if (p.publicStorage === 'granted') return;
    const r = await Filesystem.requestPermissions();
    if (r.publicStorage !== 'granted') throw new Error('storage permission was refused');
  } catch (e) {
    if (/refused/.test(e.message)) throw e;   // otherwise: not needed on this version
  }
}

/** Write text to Documents/OpeningStudy/<name>; returns the path shown to the user. */
export async function saveToDocuments(name, text) {
  await ensurePermission();
  const write = (n) => Filesystem.writeFile({
    path: `${FOLDER}/${n}`, data: text, directory: 'DOCUMENTS', encoding: 'utf8', recursive: true,
  }).then(() => `Documents/${FOLDER}/${n}`);
  try {
    return await write(name);
  } catch {
    // A file left by an earlier install of the app belongs to that install, and Android
    // won't let this one overwrite it: write beside it instead.
    return write(name.replace(/(-\d{4}-\d\d-\d\d-\d\d-\d\d-\d\d)?\.json$/, `-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`));
  }
}

/** Open Android's share sheet with the text as a .json file. */
export async function shareFile(name, text) {
  await Filesystem.writeFile({ path: name, data: text, directory: 'CACHE', encoding: 'utf8' });
  const { uri } = await Filesystem.getUri({ path: name, directory: 'CACHE' });
  await Share.share({ title: 'Opening Study data', files: [uri], dialogTitle: 'Send your Opening Study data' });
}
