/**
 * Photo upload: take or choose a picture, ask the API for a signed link, upload straight to storage,
 * then confirm. Returns the file key that features (ID check, driver documents, lost items, Drive My Car) accept.
 */
import * as ImagePicker from 'expo-image-picker';
import { api } from './api';

export type Purpose = 'driver_document' | 'id_document' | 'selfie' | 'lost_item_photo' | 'ticket_attachment' | 'dmc_photo' | 'parcel_photo' | 'company_document' | 'profile_photo';

export async function pickAndUpload(purpose: Purpose, source: 'camera' | 'library' = 'library', front = false): Promise<string | null> {
  const perm = source === 'camera' ? await ImagePicker.requestCameraPermissionsAsync() : await ImagePicker.requestMediaLibraryPermissionsAsync();
  if (!perm.granted) throw new Error(source === 'camera' ? 'Allow the camera in Settings to take the photo' : 'Allow photo access in Settings to choose a photo');
  const opts: ImagePicker.ImagePickerOptions = { mediaTypes: ['images'], quality: 0.7, cameraType: front ? ImagePicker.CameraType.front : ImagePicker.CameraType.back };
  const r = source === 'camera' ? await ImagePicker.launchCameraAsync(opts) : await ImagePicker.launchImageLibraryAsync(opts);
  if (r.canceled || !r.assets?.length) return null;
  const a = r.assets[0];
  const blob = await (await fetch(a.uri)).blob();
  const contentType = a.mimeType ?? (blob.type || 'image/jpeg');
  const signed = await api<{ key: string; upload: { url: string; method: 'PUT'; headers: Record<string, string> } }>('POST', '/v1/uploads', { purpose, contentType, sizeBytes: blob.size });
  const put = await fetch(signed.upload.url, { method: 'PUT', headers: signed.upload.headers, body: blob });
  if (!put.ok) throw new Error('The upload did not finish. Check your connection and try again.');
  await api('POST', '/v1/uploads/confirm', { key: signed.key });
  return signed.key;
}
