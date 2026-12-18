import { DynamoDB } from '@aws-sdk/client-dynamodb';
import { KMS } from '@aws-sdk/client-kms';
import { S3 } from '@aws-sdk/client-s3';
import { SecretsManager } from '@aws-sdk/client-secrets-manager';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { promises as DNS } from 'node:dns';
import { Client as Postgres, type ClientConfig } from 'pg';

const DYNAMODB_TABLE_NAME = 'tscs-demo-table-684209394034-us-east-2';
const DYNAMODB_VPCE_HOSTNAME = 'vpce-066bade1716ba5d88-pbfa7ixd.dynamodb.us-east-2.vpce.amazonaws.com';
const KMS_KEY_ALIAS = 'tscs-demo-key-684209394034-us-east-2';
const RDS_SECRET_NAME = 'AuroraClusterSecret8E4F2BC8-3YA99snDcJsn';
const S3_BUCKET_NAME = 'tscs-demo-bucket-684209394034-us-east-2';

// A warm database connects well inside 5 seconds. Aurora Serverless v2 at 0 ACU
// resumes on the first attempt (about 15 seconds, or 30 seconds or more after
// a pause longer than 24 hours), which blows that budget with "timeout expired".
const POSTGRES_CONNECT_TIMEOUT_MILLIS = 5000;
const POSTGRES_RESUME_TIMEOUT_MILLIS = 45000;

async function testDynamoDB() {
    console.log('AWS DynamoDB [Interface Endpoint]');

    try {
        const dnsResult = await DNS.lookup(DYNAMODB_VPCE_HOSTNAME);
        console.log(`${DYNAMODB_VPCE_HOSTNAME}:`, dnsResult.address);

        const dynamodb = new DynamoDB({
            region: 'us-east-2',
            endpoint: `https://${DYNAMODB_VPCE_HOSTNAME}`,
            requestHandler: new NodeHttpHandler({
                connectionTimeout: 5000,
                socketTimeout: 5000
            })
        });

        const key = crypto.randomUUID();

        const putItem = await dynamodb.putItem({
            TableName: DYNAMODB_TABLE_NAME,
            Item: {
                id: { S: key },
                value: { S: 'Hello World' }
            }
        });
        console.log('Put Item:', key, putItem.$metadata.httpStatusCode);

        const getItem = await dynamodb.getItem({
            TableName: DYNAMODB_TABLE_NAME,
            Key: {
                id: { S: key }
            }
        });
        console.log('Get Item:', getItem.Item);
    }
    catch (err: unknown) {
        console.error(err instanceof Error ? err.message : err);
    }
}

async function testKMS() {
    console.log('AWS KMS [Interface Endpoint with VPC Private DNS]');

    try {
        const dnsResult = await DNS.lookup('kms.us-east-2.amazonaws.com');
        console.log('kms.us-east-2.amazonaws.com:', dnsResult.address);

        const kms = new KMS({
            region: 'us-east-2'
        });

        const dek = await kms.generateDataKey({ KeyId: `alias/${KMS_KEY_ALIAS}`, KeySpec: 'AES_256' });
        console.log('Generate Data Key:', dek.KeyId, dek.$metadata.httpStatusCode, Buffer.from(dek.Plaintext ?? '').toString('base64'));
    }
    catch (err: unknown) {
        console.error(err instanceof Error ? err.message : err);
    }
}

function isPostgresConnectTimeout(err: unknown): boolean {
    return err instanceof Error && err.message === 'timeout expired';
}

async function closePostgres(client: Postgres): Promise<void> {
    try {
        await client.end();
    }
    catch {
        // Connect already destroyed the socket. Keep the original error.
    }
}

async function connectPostgres(config: ClientConfig): Promise<Postgres> {
    const initial = new Postgres({
        ...config,
        connectionTimeoutMillis: POSTGRES_CONNECT_TIMEOUT_MILLIS
    });

    try {
        await initial.connect();
        return initial;
    }
    catch (err: unknown) {
        await closePostgres(initial);
        // Authentication and other failures are not transient resume errors.
        if (!isPostgresConnectTimeout(err)) throw err;
    }

    // One retry. The failed attempt already asked Aurora to resume; this
    // connection waits for that resume instead of timing out at 5 seconds.
    console.log('Connection timed out; retrying once for Aurora Serverless v2 resume');

    const retry = new Postgres({
        ...config,
        connectionTimeoutMillis: POSTGRES_RESUME_TIMEOUT_MILLIS
    });

    try {
        await retry.connect();
        return retry;
    }
    catch (err: unknown) {
        await closePostgres(retry);
        throw err;
    }
}

async function testRDS() {
    console.log('AWS RDS Aurora Serverless v2 [Elastic Network Interface]');

    try {
        const secretsManager = new SecretsManager({ region: 'us-east-2' });
        const secret = await secretsManager.getSecretValue({ SecretId: RDS_SECRET_NAME });
        if (secret.SecretString === undefined) throw new Error('Database credentials not accessible...');
        const credentials = JSON.parse(secret.SecretString);
        console.log('Credentials:', credentials);

        const dnsResult = await DNS.lookup(credentials.host);
        console.log(`${credentials.host}:`, dnsResult.address);

        const client = await connectPostgres({
            host: credentials.host,
            port: credentials.port,
            user: credentials.username,
            password: credentials.password,
            ssl: { rejectUnauthorized: false }
        });

        const result = await client.query('SELECT version()');
        console.log('SELECT version():', result.rows[0].version);
        await client.end();
    }
    catch (err: unknown) {
        console.error(err instanceof Error ? err.message : err);
    }
}

async function testS3() {
    console.log('AWS S3 [Gateway Endpoint]');

    try {
        const dnsResult = await DNS.lookup('s3.us-east-2.amazonaws.com');
        console.log('s3.us-east-2.amazonaws.com:', dnsResult.address);

        const s3 = new S3({
            region: 'us-east-2'
        });

        const key = crypto.randomUUID();

        const putObject = await s3.putObject({ Bucket: S3_BUCKET_NAME, Key: key, Body: 'Hello World!' });
        console.log('Put Object:', key, putObject.$metadata.httpStatusCode);

        const getObject = await s3.getObject({ Bucket: S3_BUCKET_NAME, Key: key });
        const getObjectBody = await getObject.Body?.transformToString();
        console.log('Get Object:', key, getObjectBody);
    }
    catch (err: unknown) {
        console.error(err instanceof Error ? err.message : err);
    }
}

async function main() {
    await testDynamoDB();
    console.log();
    await testKMS();
    console.log();
    await testRDS();
    console.log();
    await testS3();
}

main().catch(err => console.error(err));
