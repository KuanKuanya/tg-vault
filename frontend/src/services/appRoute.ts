import { SETTINGS_SECTIONS, type SettingsSectionId } from '../components/pages/settingsSections';

export type FileCategory = 'all' | 'media' | 'image' | 'video' | 'audio' | 'document' | 'favorites';

export type AppRoute =
    | { kind: 'about'; needsReplace: boolean }
    | { kind: 'upload'; needsReplace: boolean }
    | { kind: 'downloads'; needsReplace: boolean }
    | { kind: 'files'; category: FileCategory; folder: string | null; query: string; storage: string | null; needsReplace: boolean }
    | { kind: 'tasks'; accountId: string | null; needsReplace: boolean }
    | { kind: 'subscriptions'; needsReplace: boolean }
    | { kind: 'mcp'; needsReplace: boolean }
    | { kind: 'resource-candidates'; needsReplace: boolean }
    | { kind: 'resource-automation'; needsReplace: boolean }
    | { kind: 'resource-operations'; needsReplace: boolean }
    | { kind: 'resource-chain'; needsReplace: boolean }
    | { kind: 'resource-sources'; needsReplace: boolean }
    | { kind: 'resource-images'; needsReplace: boolean }
    | { kind: 'resource-scale'; needsReplace: boolean }
    | { kind: 'settings'; section: SettingsSectionId; needsReplace: boolean };

const CATEGORY_PATHS: Record<FileCategory, string> = {
    all: '/files',
    media: '/files/media',
    image: '/files/images',
    video: '/files/videos',
    audio: '/files/audio',
    document: '/files/documents',

    favorites: '/files/favorites',
};

export function isFileCategory(category: string): category is FileCategory {
    return Object.hasOwn(CATEGORY_PATHS, category);
}

const PATH_CATEGORIES = new Map(Object.entries(CATEGORY_PATHS).map(([category, path]) => [path, category as FileCategory]));

function filesRoute(category: FileCategory, folder: string | null, query: string, storage: string | null): AppRoute {
    return { kind: 'files', category, folder, query, storage, needsReplace: false };
}

export function parseAppRoute(location: Pick<Location, 'pathname' | 'search'>): AppRoute {
    const pathname = location.pathname.replace(/\/+$/, '') || '/';
    if (pathname === '/') return { kind: 'upload', needsReplace: false };
    if (pathname === '/upload') return { kind: 'upload', needsReplace: true };
    if (pathname === '/about') return { kind: 'about', needsReplace: false };
    if (pathname === '/downloads') return { kind: 'downloads', needsReplace: false };
    const category = PATH_CATEGORIES.get(pathname);
    if (category) {
        const params = new URLSearchParams(location.search);
        return filesRoute(category, params.get('folder'), params.get('q') || '', params.get('storage'));
    }
    if (pathname === '/tasks') {
        const params = new URLSearchParams(location.search);
        return { kind: 'tasks', accountId: params.get('accountId'), needsReplace: false };
    }
    if (pathname === '/subscriptions') return { kind: 'subscriptions', needsReplace: false };
    if (pathname === '/ai-access' || pathname === '/settings/mcp') {
        return { kind: 'mcp', needsReplace: pathname === '/settings/mcp' };
    }
    if (pathname === '/resource-candidates') return { kind: 'resource-candidates', needsReplace: false };
    if (pathname === '/resource-automation') return { kind: 'resource-automation', needsReplace: false };
    if (pathname === '/resource-operations') return { kind: 'resource-operations', needsReplace: false };
    if (pathname === '/resource-chain') return { kind: 'resource-chain', needsReplace: false };
    if (pathname === '/resource-sources') return { kind: 'resource-sources', needsReplace: false };
    if (pathname === '/resource-images') return { kind: 'resource-images', needsReplace: false };
    if (pathname === '/resource-scale') return { kind: 'resource-scale', needsReplace: false };
    if (pathname.startsWith('/settings/')) {
        const section = SETTINGS_SECTIONS.find(item => item.id === pathname.slice('/settings/'.length));
        if (section) return { kind: 'settings', section: section.id, needsReplace: false };
    }
    return { kind: 'upload', needsReplace: true };
}

export function appRouteHref(route: AppRoute): string {
    if (route.kind === 'about') return '/about';
    if (route.kind === 'upload') return '/';
    if (route.kind === 'downloads') return '/downloads';
    if (route.kind === 'tasks') {
        const params = new URLSearchParams();
        if (route.accountId) params.set('accountId', route.accountId);
        const search = params.toString();
        return `/tasks${search ? `?${search}` : ''}`;
    }
    if (route.kind === 'settings') return `/settings/${route.section}`;
    if (route.kind === 'subscriptions') return '/subscriptions';
    if (route.kind === 'mcp') return '/ai-access';
    if (route.kind === 'resource-candidates') return '/resource-candidates';
    if (route.kind === 'resource-automation') return '/resource-automation';
    if (route.kind === 'resource-operations') return '/resource-operations';
    if (route.kind === 'resource-chain') return '/resource-chain';
    if (route.kind === 'resource-sources') return '/resource-sources';
    if (route.kind === 'resource-images') return '/resource-images';
    if (route.kind === 'resource-scale') return '/resource-scale';
    const params = new URLSearchParams();
    if (route.folder) params.set('folder', route.folder);
    if (route.query) params.set('q', route.query);
    if (route.storage) params.set('storage', route.storage);
    const search = params.toString();
    return `${CATEGORY_PATHS[route.category]}${search ? `?${search}` : ''}`;
}

export function routeForCategory(category: string, options: { folder?: string | null; query?: string; storage?: string | null } = {}): AppRoute {
    if (category === 'about') return { kind: 'about', needsReplace: false };
    if (category === 'upload') return { kind: 'upload', needsReplace: false };
    if (category === 'downloads') return { kind: 'downloads', needsReplace: false };
    if (category === 'tasks') return { kind: 'tasks', accountId: null, needsReplace: false };
    if (category === 'subscriptions') return { kind: 'subscriptions', needsReplace: false };
    if (category === 'mcp') return { kind: 'mcp', needsReplace: false };
    if (category === 'resource-candidates') return { kind: 'resource-candidates', needsReplace: false };
    if (category === 'resource-automation') return { kind: 'resource-automation', needsReplace: false };
    if (category === 'resource-operations') return { kind: 'resource-operations', needsReplace: false };
    if (category === 'resource-chain') return { kind: 'resource-chain', needsReplace: false };
    if (category === 'resource-sources') return { kind: 'resource-sources', needsReplace: false };
    if (category === 'resource-images') return { kind: 'resource-images', needsReplace: false };
    if (category === 'resource-scale') return { kind: 'resource-scale', needsReplace: false };
    if (category === 'settings') return routeForSettings('general');
    const safeCategory = isFileCategory(category) ? category : 'all';
    return filesRoute(safeCategory, options.folder ?? null, options.query ?? '', options.storage ?? null);
}

export function routeForSettings(section: SettingsSectionId): AppRoute {
    return { kind: 'settings', section, needsReplace: false };
}
