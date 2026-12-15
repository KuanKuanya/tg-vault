import { assertDatabaseCurrent, pool } from '../src/db/index.js';
import { verifyDistributionFixture } from './distribution-fixture.js';
import { seedProcessingFixture } from './processing-fixture.js';

try {
    await assertDatabaseCurrent();
    await verifyDistributionFixture();
    await seedProcessingFixture();
} finally {
    await pool.end();
}
