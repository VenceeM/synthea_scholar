import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import * as bcrypt from 'bcrypt';

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });

async function main() {
  const ownerEmail = process.env.SEED_OWNER_EMAIL ?? 'owner@synthea.local';
  const ownerPassword = process.env.SEED_OWNER_PASSWORD ?? 'changeme123';

  const owner = await prisma.user.upsert({
    where: { email: ownerEmail },
    update: {},
    create: {
      email: ownerEmail,
      passwordHash: await bcrypt.hash(ownerPassword, 10),
      role: 'owner',
    },
  });
  console.log(`Seeded owner user: ${owner.email} (id: ${owner.id})`);

  const docsData = [
    {
      title: 'Inverter Manual — MPPT Charge Controller Guide',
      sourceType: 'pdf',
      status: 'chunked',
      chunks: [
        'The MPPT (maximum power point tracking) controller regulates charging voltage to 28.4V for lithium iron phosphate battery banks under standard conditions.',
        'Partial shading of a solar panel array significantly reduces total solar panel output, sometimes by more than the shaded fraction alone would suggest.',
      ],
    },
    {
      title: 'Battery Chemistry Research Paper — LFP Charging Behavior',
      sourceType: 'pdf',
      status: 'chunked',
      chunks: [
        'Maximum power point tracking (MPPT) charge controllers for LFP battery banks should target 29.2V during the absorption charge stage to fully saturate the cells.',
        'Charging voltage requirements vary by chemistry: LFP cells differ substantially from lead-acid or NMC chemistries in their optimal absorption voltage.',
      ],
    },
    {
      title: 'Solar Array Field Notes — Partial Shading Effects',
      sourceType: 'text',
      status: 'chunked',
      chunks: [
        'Field measurements confirm that partial shading reduces solar panel output disproportionately when shaded cells are in series with unshaded ones.',
      ],
    },
  ];

  for (const [docIndex, docData] of docsData.entries()) {
    const document = await prisma.document.create({
      data: {
        title: docData.title,
        sourceType: docData.sourceType,
        status: docData.status,
        metadata: { seed: true },
      },
    });

    for (const [order, content] of docData.chunks.entries()) {
      await prisma.chunk.create({
        data: {
          documentId: document.id,
          content,
          order,
        },
      });
    }

    console.log(`Seeded document ${docIndex + 1}/${docsData.length}: ${document.title}`);
  }

  const firstChunk = await prisma.chunk.findFirst({
    orderBy: { createdAt: 'asc' },
  });

  if (firstChunk) {
    await prisma.claim.create({
      data: {
        chunkId: firstChunk.id,
        text: 'The MPPT controller regulates charging voltage to 28.4V for LFP battery banks.',
        subject: 'MPPT Controller',
        predicate: 'regulates charging voltage to',
        object: '28.4V (LFP)',
        confidence: 0.9,
      },
    });
    console.log('Seeded one sample claim.');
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
