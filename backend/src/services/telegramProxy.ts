import type { ProxyInterface } from 'telegram/network/connection/TCPMTProxy.js';

function readOptional(value: string | undefined): string | undefined {
    const trimmed = value?.trim();
    return trimmed || undefined;
}

export function getTelegramProxy(): ProxyInterface | undefined {
    const host = readOptional(process.env.TELEGRAM_PROXY_HOST);
    const portValue = readOptional(process.env.TELEGRAM_PROXY_PORT);
    if (!host && !portValue) return undefined;
    if (!host || !portValue) throw new Error('TELEGRAM_PROXY_HOST and TELEGRAM_PROXY_PORT must be configured together');

    const port = Number.parseInt(portValue, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('TELEGRAM_PROXY_PORT must be an integer between 1 and 65535');
    }

    const proxyType = (readOptional(process.env.TELEGRAM_PROXY_TYPE) || 'socks5').toLowerCase();
    if (proxyType !== 'socks4' && proxyType !== 'socks5') {
        throw new Error('TELEGRAM_PROXY_TYPE must be socks4 or socks5');
    }

    const timeoutValue = readOptional(process.env.TELEGRAM_PROXY_TIMEOUT_SECONDS);
    let timeout: number | undefined;
    if (timeoutValue) {
        const parsedTimeout = Number.parseInt(timeoutValue, 10);
        if (!Number.isInteger(parsedTimeout) || parsedTimeout < 1 || parsedTimeout > 120) {
            throw new Error('TELEGRAM_PROXY_TIMEOUT_SECONDS must be an integer between 1 and 120');
        }
        timeout = parsedTimeout;
    }

    return {
        ip: host,
        port,
        socksType: proxyType === 'socks4' ? 4 : 5,
        timeout,
        username: readOptional(process.env.TELEGRAM_PROXY_USERNAME),
        password: readOptional(process.env.TELEGRAM_PROXY_PASSWORD),
    };
}