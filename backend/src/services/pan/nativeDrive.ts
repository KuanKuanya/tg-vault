import type { CloudDrive } from './cloudSave.js';

export class SessionExpired extends Error {}

export interface QrSession {
    qrImage: string;
    poll(): Promise<{ status: 'waiting' | 'scanned' | 'expired' } | { status: 'confirmed'; credential: string }>;
}

export interface NativeProvider {
    start(): Promise<QrSession>;
    identify(credential: string): Promise<{ id: string; name: string }>;
    drive(label: string, credential: string): CloudDrive;
}
