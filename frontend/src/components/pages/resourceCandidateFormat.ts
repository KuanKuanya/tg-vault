export function dateOf(value: string | null | undefined, fallback: string) {
    if (!value) return fallback;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export function confidenceOf(value: number | string | null | undefined, fallback: string) {
    if (value == null || value === '') return fallback;
    const confidence = Number(value);
    if (!Number.isFinite(confidence)) return fallback;
    return `${Math.round(confidence <= 1 ? confidence * 100 : confidence)}%`;
}

export function previewOf(value: string | null | undefined, fallback: string) {
    const text = value?.trim();
    if (!text) return fallback;
    return text.length > 220 ? `${text.slice(0, 220)}…` : text;
}
