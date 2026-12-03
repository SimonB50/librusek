import {Capacitor} from "@capacitor/core";
import {Directory, Filesystem} from "@capacitor/filesystem";
import {Share} from "@capacitor/share";
import {FileOpener} from "@capacitor-community/file-opener";

const toBase64 = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve((reader.result as string).split(",", 2)[1] ?? "");
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

/**
 * Hands a downloaded file to the user.
 * - web: regular browser download
 * - native: written to the app cache, then
 *   - `open`: opened in the default app for its type (e.g. a PDF viewer), share sheet if that fails
 *   - otherwise: the system share sheet ("Open with…", save to Files, send…)
 */
const saveFile = async (blob: Blob, filename: string, {open = false}: {open?: boolean} = {}) => {
  if (!Capacitor.isNativePlatform()) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60 * 1000);
    return;
  }
  const {uri} = await Filesystem.writeFile({
    path: filename,
    data: await toBase64(blob),
    directory: Directory.Cache,
    recursive: true,
  });
  if (open) {
    try {
      await FileOpener.open({filePath: uri, contentType: blob.type || undefined, openWithDefault: true});
      return;
    } catch (error) {
      // No app for this type (or the opener failed) - the share sheet still lets the user save/send it
      console.warn("Opening the file failed, falling back to the share sheet", error);
    }
  }
  await Share.share({title: filename, files: [uri]});
};

export {saveFile};
