function requireEnv(key: string, fallback?: string): string {
    const value = process.env[key] ?? fallback;
    if (value === undefined || value === '') {
        throw new Error(`Missing required environment variable: ${key}`);
    }
    return value;
}

/** Empty values (e.g. `KEY=` copied from `.env.example`) count as unset. */
function optionalEnv(key: string, fallback: string): string {
    const value = process.env[key];
    return value === undefined || value === '' ? fallback : value;
}

export const env = {
    port: parseInt(optionalEnv('PORT', '9000'), 10),
    databaseHost: optionalEnv('DATABASE_HOST', '127.0.0.1'),
    databasePort: parseInt(optionalEnv('DATABASE_PORT', '3306'), 10),
    databaseUsername: optionalEnv('DATABASE_USER', optionalEnv('DATABASE_USERNAME', 'root')),
    databasePassword: optionalEnv('DATABASE_PASSWORD', ''),
    databaseName: optionalEnv('DATABASE_NAME', 'whatsapp_api'),
    /** Default 1: Bun SQL pode travar com pool MySQL > 1 em queries sequenciais (Windows). */
    databasePoolMax: parseInt(optionalEnv('DATABASE_POOL_MAX', '1'), 10),
    jwtSecretKey: optionalEnv('JWT_SECRET_KEY', 'msdu8nbrdkdhe7'),
    /** Server-to-server key required to read conversations (header X-Service-Key). Empty = reading disabled. */
    serviceApiKey: optionalEnv('SERVICE_API_KEY', ''),
    jwtSecretPublicKey: optionalEnv('JWT_SECRET_KEY_PUBLIC', 'msdu8nbrdkdhe7++'),
    jwtAccessTokenTime: parseInt(optionalEnv('JWT_ACCESS_TOKEN_TIME', '10'), 10),
    testTenantId: parseInt(optionalEnv('TEST_TENANT_ID', '0'), 10),
    testJwtToken: optionalEnv('TEST_JWT_TOKEN', ''),
    testRecipientPhone: optionalEnv('TEST_RECIPIENT_PHONE', ''),
} as const;

export { requireEnv, optionalEnv };
