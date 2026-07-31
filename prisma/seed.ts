import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import * as bcrypt from 'bcrypt';

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });

interface SeedDoc {
  title: string;
  sourceType: string;
  status: string;
  chunks: string[];
  claim: { chunkIndex: number; text: string; subject: string; predicate: string; object: string; confidence: number };
}

interface SeedOrg {
  slug: string;
  name: string;
  ownerEmailEnv: string;
  ownerPasswordEnv: string;
  defaultOwnerEmail: string;
  docs: SeedDoc[];
}

// Two orgs with deliberately similar-but-distinct inverter-manual content (same concept
// vocabulary -- "MPPT controller", "solar panel output" -- different numbers per org) so
// Phase 9's cross-org concept-resolution isolation is actually exercised, not just assumed.
const orgsData: SeedOrg[] = [
  {
    slug: 'aurora-solar',
    name: 'Aurora Solar Co.',
    ownerEmailEnv: 'SEED_ORG1_OWNER_EMAIL',
    ownerPasswordEnv: 'SEED_ORG1_OWNER_PASSWORD',
    defaultOwnerEmail: 'owner@aurora.synthea.local',
    docs: [
      {
        title: 'Inverter Manual — MPPT Charge Controller Guide',
        sourceType: 'pdf',
        status: 'chunked',
        chunks: [
          'The MPPT (maximum power point tracking) controller regulates charging voltage to 28.4V for lithium iron phosphate battery banks under standard conditions.',
          'Partial shading of a solar panel array significantly reduces total solar panel output, sometimes by more than the shaded fraction alone would suggest.',
        ],
        claim: {
          chunkIndex: 0,
          text: 'The MPPT controller regulates charging voltage to 28.4V for LFP battery banks.',
          subject: 'MPPT Controller',
          predicate: 'regulates charging voltage to',
          object: '28.4V (LFP)',
          confidence: 0.9,
        },
      },
      {
        title: 'Battery Chemistry Research Paper — LFP Charging Behavior',
        sourceType: 'pdf',
        status: 'chunked',
        chunks: [
          'Maximum power point tracking (MPPT) charge controllers for LFP battery banks should target 29.2V during the absorption charge stage to fully saturate the cells.',
          'Charging voltage requirements vary by chemistry: LFP cells differ substantially from lead-acid or NMC chemistries in their optimal absorption voltage.',
        ],
        claim: {
          chunkIndex: 0,
          text: 'MPPT charge controllers for LFP battery banks should target 29.2V during absorption charge.',
          subject: 'MPPT Controller',
          predicate: 'targets absorption voltage of',
          object: '29.2V (LFP)',
          confidence: 0.85,
        },
      },
      {
        title: 'Solar Array Field Notes — Partial Shading Effects',
        sourceType: 'text',
        status: 'chunked',
        chunks: [
          'Field measurements confirm that partial shading reduces solar panel output disproportionately when shaded cells are in series with unshaded ones.',
        ],
        claim: {
          chunkIndex: 0,
          text: 'Partial shading reduces solar panel output disproportionately when cells are in series.',
          subject: 'Partial Shading',
          predicate: 'reduces',
          object: 'Solar Panel Output',
          confidence: 0.8,
        },
      },
    ],
  },
  {
    slug: 'helios-energy',
    name: 'Helios Energy Ltd.',
    ownerEmailEnv: 'SEED_ORG2_OWNER_EMAIL',
    ownerPasswordEnv: 'SEED_ORG2_OWNER_PASSWORD',
    defaultOwnerEmail: 'owner@helios.synthea.local',
    docs: [
      {
        title: 'SCC-3000 Solar Charge Controller — Installation & Operation Manual',
        sourceType: 'pdf',
        status: 'chunked',
        chunks: [
          'The MPPT controller on the SCC-3000 regulates charging voltage to 27.6V float for sealed AGM battery banks under normal operating conditions.',
          'Partial shading of a solar panel array can reduce total solar panel output well beyond the shaded percentage, particularly in series-wired strings.',
        ],
        claim: {
          chunkIndex: 0,
          text: 'The SCC-3000 MPPT controller regulates charging voltage to 27.6V float for AGM battery banks.',
          subject: 'MPPT Controller',
          predicate: 'regulates charging voltage to',
          object: '27.6V (AGM)',
          confidence: 0.9,
        },
      },
      {
        title: 'AGM Battery Technical Bulletin — Float Charging Behavior',
        sourceType: 'pdf',
        status: 'chunked',
        chunks: [
          'Maximum power point tracking (MPPT) charge controllers for sealed AGM battery banks should target 28.8V during the bulk charge stage before dropping to float.',
          'Charging voltage requirements vary by chemistry: AGM cells require materially different float voltages than LFP or lithium-ion chemistries.',
        ],
        claim: {
          chunkIndex: 0,
          text: 'MPPT charge controllers for AGM battery banks should target 28.8V during bulk charge.',
          subject: 'MPPT Controller',
          predicate: 'targets bulk charge voltage of',
          object: '28.8V (AGM)',
          confidence: 0.85,
        },
      },
      {
        title: 'Rooftop Array Commissioning Notes — Shading Observations',
        sourceType: 'text',
        status: 'chunked',
        chunks: [
          'Commissioning measurements show that partial shading reduces solar panel output disproportionately whenever shaded cells share a series string with unshaded ones.',
        ],
        claim: {
          chunkIndex: 0,
          text: 'Partial shading reduces solar panel output disproportionately in series-wired strings.',
          subject: 'Partial Shading',
          predicate: 'reduces',
          object: 'Solar Panel Output',
          confidence: 0.8,
        },
      },
    ],
  },
];

async function seedOrg(org: SeedOrg): Promise<void> {
  const ownerEmail = process.env[org.ownerEmailEnv] ?? org.defaultOwnerEmail;
  const ownerPassword = process.env[org.ownerPasswordEnv] ?? 'changeme123';

  const organization = await prisma.organization.upsert({
    where: { slug: org.slug },
    update: {},
    create: { slug: org.slug, name: org.name },
  });
  console.log(`Seeded organization: ${organization.name} (id: ${organization.id})`);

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
  console.log(`Seeded owner user: ${owner.email} (id: ${owner.id})`);

  for (const [docIndex, docData] of org.docs.entries()) {
    const document = await prisma.document.create({
      data: {
        organizationId: organization.id,
        title: docData.title,
        sourceType: docData.sourceType,
        status: docData.status,
        metadata: { seed: true },
      },
    });

    const chunks: Awaited<ReturnType<typeof prisma.chunk.create>>[] = [];
    for (const [order, content] of docData.chunks.entries()) {
      chunks.push(
        await prisma.chunk.create({
          data: { documentId: document.id, content, order },
        }),
      );
    }

    console.log(`Seeded document ${docIndex + 1}/${org.docs.length}: ${document.title}`);

    const targetChunk = chunks[docData.claim.chunkIndex];
    if (targetChunk) {
      await prisma.claim.create({
        data: {
          chunkId: targetChunk.id,
          text: docData.claim.text,
          subject: docData.claim.subject,
          predicate: docData.claim.predicate,
          object: docData.claim.object,
          confidence: docData.claim.confidence,
        },
      });
    }
  }
  console.log(`Seeded ${org.docs.length} claim(s) for ${organization.name}.`);
}

async function main() {
  for (const org of orgsData) {
    await seedOrg(org);
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
