import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import * as bcrypt from 'bcrypt';

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });

// Bootstraps a single real organization + its founding owner. There's no public
// /auth/register endpoint by design (Phase 2 -- owner accounts are provisioned, not
// self-signed-up), so this is the only way to create a client's first account against a
// fresh (e.g. production) database. Unlike seed.ts, this creates no demo documents/claims --
// just an empty org a real client logs into. Idempotent (upsert on slug/email), safe to re-run.
//
// Usage: ORG_NAME="Acme Corp" ORG_SLUG=acme OWNER_EMAIL=owner@acme.com OWNER_PASSWORD=... npx tsx prisma/create-org.ts

async function main() {
  const name = process.env.ORG_NAME;
  const slug = process.env.ORG_SLUG;
  const ownerEmail = process.env.OWNER_EMAIL;
  const ownerPassword = process.env.OWNER_PASSWORD;

  if (!name || !slug || !ownerEmail || !ownerPassword) {
    throw new Error('Set ORG_NAME, ORG_SLUG, OWNER_EMAIL, and OWNER_PASSWORD env vars before running this script.');
  }

  const organization = await prisma.organization.upsert({
    where: { slug },
    update: {},
    create: { slug, name },
  });
  console.log(`Organization: ${organization.name} (id: ${organization.id})`);

  const owner = await prisma.user.upsert({
    where: { email: ownerEmail },
    update: {},
    create: {
      email: ownerEmail,
      passwordHash: await bcrypt.hash(ownerPassword, 10),
      role: 'owner',
      organizationId: organization.id,
      isPrimaryOwner: true,
    },
  });
  console.log(`Owner user: ${owner.email} (id: ${owner.id})`);
  console.log('Have them sign in and change this password from Account Settings right away.');
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
