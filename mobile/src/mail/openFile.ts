import { Platform } from 'react-native';

/**
 * A file of the server's, opened on the phone as Gmail opens an attachment: downloaded with the
 * person's session into the app's cache, then shown by the app the phone opens its kind with, or
 * offered to share and save when none does.
 */
export async function openFile(url: string, authorization: string, name: string, type: string) {
  const { Directory, File, Paths } = require('expo-file-system') as typeof import('expo-file-system');
  const Sharing = require('expo-sharing') as typeof import('expo-sharing');
  // A folder of its own for each, so that the file keeps its name.
  const folder = new Directory(Paths.cache, 'attachments', String(Date.now()));
  folder.create({ intermediates: true, idempotent: true });
  const file = await File.downloadFileAsync(url, new File(folder, name), { headers: { authorization } });
  if (Platform.OS === 'android') {
    const IntentLauncher = require('expo-intent-launcher') as typeof import('expo-intent-launcher');
    try {
      await IntentLauncher.startActivityAsync('android.intent.action.VIEW', {
        data: file.contentUri,
        type: type || 'application/octet-stream',
        // Lets the app it opens in read it.
        flags: 1,
      });
      return;
    } catch {
      // No app opens this kind of file: it is offered to share or save instead.
    }
  }
  await Sharing.shareAsync(file.uri, { mimeType: type, dialogTitle: name });
}
