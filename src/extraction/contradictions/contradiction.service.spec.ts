import { ContradictionService } from './contradiction.service';
import { PrismaService } from '../../prisma/prisma.service';
import type { TenantPrismaClient } from '../../prisma/prisma.module';
import { LlmService } from '../llm/llm.service';
import { PromptService } from '../prompts/prompt.service';

interface ClaimFixture {
  id: string;
  subject: string;
  predicate: string;
  object: string;
  text: string;
  chunk: { documentId: string; document: { title: string } };
}

function makeClaim(
  overrides: Partial<ClaimFixture> & { id: string },
): ClaimFixture {
  return {
    subject: 'Employees',
    predicate: 'must',
    object: 'comply',
    text: 'Employees must comply with the policy.',
    chunk: { documentId: 'doc-1', document: { title: 'Policy A' } },
    ...overrides,
  };
}

describe('ContradictionService', () => {
  let service: ContradictionService;
  let prisma: {
    conceptClaim: { findMany: jest.Mock };
  };
  let tenantPrisma: {
    concept: { findUniqueOrThrow: jest.Mock };
    organization: { findUnique: jest.Mock };
    contradiction: { findFirst: jest.Mock; create: jest.Mock };
  };
  let llm: { completeJson: jest.Mock };
  let prompts: { getOrCreate: jest.Mock };

  beforeEach(() => {
    prisma = {
      conceptClaim: { findMany: jest.fn() },
    };
    tenantPrisma = {
      concept: {
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ id: 'concept-1', name: 'Employees' }),
      },
      organization: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ departments: ['HR', 'Sales'] }),
      },
      contradiction: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({}),
      },
    };
    llm = { completeJson: jest.fn() };
    prompts = { getOrCreate: jest.fn().mockResolvedValue('system prompt') };

    service = new ContradictionService(
      prisma as unknown as PrismaService,
      tenantPrisma as unknown as TenantPrismaClient,
      llm as unknown as LlmService,
      prompts as unknown as PromptService,
    );
  });

  function setConceptClaims(claims: ClaimFixture[]) {
    prisma.conceptClaim.findMany.mockResolvedValue(
      claims.map((claim) => ({ claim })),
    );
  }

  it('returns 0 without calling the LLM when fewer than 2 claims exist', async () => {
    setConceptClaims([makeClaim({ id: 'c1' })]);

    const created = await service.detectForConcept('concept-1', 'org-1');

    expect(created).toBe(0);
    expect(llm.completeJson).not.toHaveBeenCalled();
  });

  it('returns 0 without calling the LLM when all claims come from the same document', async () => {
    setConceptClaims([
      makeClaim({
        id: 'c1',
        chunk: { documentId: 'doc-1', document: { title: 'Policy A' } },
      }),
      makeClaim({
        id: 'c2',
        chunk: { documentId: 'doc-1', document: { title: 'Policy A' } },
      }),
    ]);

    const created = await service.detectForConcept('concept-1', 'org-1');

    expect(created).toBe(0);
    expect(llm.completeJson).not.toHaveBeenCalled();
  });

  it('drops a decision whose two claims have identical text (deterministic backstop)', async () => {
    setConceptClaims([
      makeClaim({
        id: 'c1',
        text: 'Employees get 15 days PTO.',
        chunk: { documentId: 'doc-1', document: { title: 'A' } },
      }),
      makeClaim({
        id: 'c2',
        text: 'Employees get 15 days PTO.',
        chunk: { documentId: 'doc-2', document: { title: 'B' } },
      }),
    ]);
    llm.completeJson.mockResolvedValue([
      {
        claimAIndex: 0,
        claimBIndex: 1,
        explanation: 'They conflict on PTO days.',
      },
    ]);

    const created = await service.detectForConcept('concept-1', 'org-1');

    expect(created).toBe(0);
    expect(tenantPrisma.contradiction.create).not.toHaveBeenCalled();
  });

  it('drops a decision where one claim text is a verbatim substring of the other', async () => {
    setConceptClaims([
      makeClaim({
        id: 'c1',
        text: 'Employees are provided up to 5 paid days of bereavement leave for an immediate family member, and 3 days for extended family.',
        chunk: { documentId: 'doc-1', document: { title: 'A' } },
      }),
      makeClaim({
        id: 'c2',
        text: 'Employees are provided up to 5 paid days of bereavement leave for an immediate family member',
        chunk: { documentId: 'doc-2', document: { title: 'B' } },
      }),
    ]);
    llm.completeJson.mockResolvedValue([
      {
        claimAIndex: 0,
        claimBIndex: 1,
        explanation: 'Scope discrepancy on bereavement leave.',
      },
    ]);

    const created = await service.detectForConcept('concept-1', 'org-1');

    expect(created).toBe(0);
    expect(tenantPrisma.contradiction.create).not.toHaveBeenCalled();
  });

  it('drops a decision whose explanation self-reports no real contradiction', async () => {
    setConceptClaims([
      makeClaim({
        id: 'c1',
        text: 'A distinct first claim about employees.',
        chunk: { documentId: 'doc-1', document: { title: 'A' } },
      }),
      makeClaim({
        id: 'c2',
        text: 'A distinct second claim about employees.',
        chunk: { documentId: 'doc-2', document: { title: 'B' } },
      }),
    ]);
    llm.completeJson.mockResolvedValue([
      {
        claimAIndex: 0,
        claimBIndex: 1,
        explanation:
          'Claim 1 does not conflict with the details in Claim 0; they cover different topics.',
      },
    ]);

    const created = await service.detectForConcept('concept-1', 'org-1');

    expect(created).toBe(0);
    expect(tenantPrisma.contradiction.create).not.toHaveBeenCalled();
  });

  it('drops a decision whose explanation flatly says the claims are consistent (regression: "are consistent" paraphrase slipping past the narrower "appears consistent" pattern)', async () => {
    setConceptClaims([
      makeClaim({
        id: 'c1',
        text: 'Employees are expected to be reliably available during core hours of 10:00 AM to 3:00 PM local time regardless of location.',
        chunk: { documentId: 'doc-1', document: { title: 'A' } },
      }),
      makeClaim({
        id: 'c2',
        text: 'Regardless of location, employees are expected to be reachable during core hours of 10:00 AM to 3:00 PM in their assigned time zone.',
        chunk: { documentId: 'doc-2', document: { title: 'B' } },
      }),
    ]);
    llm.completeJson.mockResolvedValue([
      {
        claimAIndex: 0,
        claimBIndex: 1,
        issueTitle: 'Core Hours Availability Requirement',
        explanation:
          "The claims are consistent, but claim 0 does not mention 'assigned time zone' which is specified in claim 1.",
      },
    ]);

    const created = await service.detectForConcept('concept-1', 'org-1');

    expect(created).toBe(0);
    expect(tenantPrisma.contradiction.create).not.toHaveBeenCalled();
  });

  it('drops a decision whose explanation says the claims are "not comparable facts" (regression: real false positive found auditing live Aurora data -- office locations paired against unrelated company-values claim, both merely sharing "Northgate Analytics" as concept)', async () => {
    setConceptClaims([
      makeClaim({
        id: 'c1',
        text: 'We operate across three offices (Austin, Denver, and a satellite office in Manila) with an increasingly distributed workforce.',
        chunk: { documentId: 'doc-1', document: { title: 'A' } },
      }),
      makeClaim({
        id: 'c2',
        text: 'Our values — Ownership, Candor, and Customer Obsession — inform how we hire, evaluate, and make decisions company-wide.',
        chunk: { documentId: 'doc-2', document: { title: 'B' } },
      }),
    ]);
    llm.completeJson.mockResolvedValue([
      {
        claimAIndex: 0,
        claimBIndex: 1,
        issueTitle: 'Operational Structure Reporting Discrepancy',
        explanation:
          'Claim 1 states the company operates across three offices, whereas Claim 2 lists five functional departments. These are not comparable facts.',
      },
    ]);

    const created = await service.detectForConcept('concept-1', 'org-1');

    expect(created).toBe(0);
    expect(tenantPrisma.contradiction.create).not.toHaveBeenCalled();
  });

  it('drops a decision whose explanation says the claims are "independent pieces of information" (regression: real false positive on "IT Security" pairing a staffing claim against an unrelated budget figure)', async () => {
    setConceptClaims([
      makeClaim({
        id: 'c1',
        text: 'IT Security maintains a 24/7 on-call rotation.',
        chunk: { documentId: 'doc-1', document: { title: 'A' } },
      }),
      makeClaim({
        id: 'c2',
        text: 'Department | Budget | Actual | Variance | IT & Security | $1.9M | $2.2M | +15.8%',
        chunk: { documentId: 'doc-2', document: { title: 'B' } },
      }),
    ]);
    llm.completeJson.mockResolvedValue([
      {
        claimAIndex: 0,
        claimBIndex: 1,
        issueTitle: 'Disparate Operational Details',
        explanation:
          'The claims discuss different aspects of IT & Security. Claim 1 describes ongoing staff availability, while Claim 2 reports the actual quarterly expenditure. They are independent pieces of information.',
      },
    ]);

    const created = await service.detectForConcept('concept-1', 'org-1');

    expect(created).toBe(0);
    expect(tenantPrisma.contradiction.create).not.toHaveBeenCalled();
  });

  it('drops a decision whose explanation opens with "Both claims agree" (regression: real false positive on "Partial Shading" pairing a claim against its own elaboration)', async () => {
    setConceptClaims([
      makeClaim({
        id: 'c1',
        text: 'Partial shading reduces solar panel output disproportionately in series-wired strings.',
        chunk: { documentId: 'doc-1', document: { title: 'A' } },
      }),
      makeClaim({
        id: 'c2',
        text: 'Partial shading of a solar panel array can reduce total solar panel output well beyond the shaded percentage, particularly in series-wired strings.',
        chunk: { documentId: 'doc-2', document: { title: 'B' } },
      }),
    ]);
    llm.completeJson.mockResolvedValue([
      {
        claimAIndex: 0,
        claimBIndex: 1,
        issueTitle: 'Shading Loss Quantification Detail',
        explanation:
          "Both claims agree that partial shading reduces output, and both mention disproportionate reduction in series-wired strings. Claim 0 states it 'reduces' while Claim 1 specifies the reduction can be 'well beyond the shaded percentage', which is a more detailed warning about the severity of the loss.",
      },
    ]);

    const created = await service.detectForConcept('concept-1', 'org-1');

    expect(created).toBe(0);
    expect(tenantPrisma.contradiction.create).not.toHaveBeenCalled();
  });

  it('drops a decision with a blank explanation even if isRawContradictionDecision matched', async () => {
    setConceptClaims([
      makeClaim({
        id: 'c1',
        text: 'First distinct claim.',
        chunk: { documentId: 'doc-1', document: { title: 'A' } },
      }),
      makeClaim({
        id: 'c2',
        text: 'Second distinct claim.',
        chunk: { documentId: 'doc-2', document: { title: 'B' } },
      }),
    ]);
    llm.completeJson.mockResolvedValue([
      {
        claimAIndex: 0,
        claimBIndex: 1,
        sharedParameter: 'some parameter',
        explanation: '   ',
      },
    ]);

    const created = await service.detectForConcept('concept-1', 'org-1');

    expect(created).toBe(0);
    expect(tenantPrisma.contradiction.create).not.toHaveBeenCalled();
  });

  it('drops a decision with no sharedParameter named, even with an otherwise well-formed explanation (Round 6: forcing-function gate for the "genuinely unrelated facts" false-positive family)', async () => {
    setConceptClaims([
      makeClaim({
        id: 'c1',
        text: 'IT Security maintains a 24/7 on-call rotation.',
        chunk: { documentId: 'doc-1', document: { title: 'A' } },
      }),
      makeClaim({
        id: 'c2',
        text: 'IT & Security actual expense was $2.2M.',
        chunk: { documentId: 'doc-2', document: { title: 'B' } },
      }),
    ]);
    llm.completeJson.mockResolvedValue([
      {
        claimAIndex: 0,
        claimBIndex: 1,
        // sharedParameter deliberately omitted -- the model couldn't name one because there
        // isn't one (staffing schedule vs. a dollar figure), but emitted a decision anyway.
        explanation:
          'One claim is about staffing and the other is a budget figure.',
      },
    ]);

    const created = await service.detectForConcept('concept-1', 'org-1');

    expect(created).toBe(0);
    expect(tenantPrisma.contradiction.create).not.toHaveBeenCalled();
  });

  it('persists a genuine contradiction and validates severity/owner against known lists', async () => {
    setConceptClaims([
      makeClaim({
        id: 'c1',
        text: 'PTO carryover cap is 5 days.',
        chunk: { documentId: 'doc-1', document: { title: 'A' } },
      }),
      makeClaim({
        id: 'c2',
        text: 'PTO carryover cap is 10 days.',
        chunk: { documentId: 'doc-2', document: { title: 'B' } },
      }),
    ]);
    llm.completeJson.mockResolvedValue([
      {
        claimAIndex: 0,
        claimBIndex: 1,
        sharedParameter: 'PTO carryover cap in days',
        explanation: 'Documents A and B state different PTO carryover caps.',
        issueTitle: 'PTO Carryover Cap Conflict',
        businessImpact: 'Payroll may apply the wrong cap.',
        suggestedSeverity: 'HIGH', // uppercase on purpose -- normalizeDecision must lowercase it
        suggestedOwner: 'HR',
      },
    ]);

    const created = await service.detectForConcept('concept-1', 'org-1');

    expect(created).toBe(1);
    expect(tenantPrisma.contradiction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          claimAId: 'c1',
          claimBId: 'c2',
          issueTitle: 'PTO Carryover Cap Conflict',
          suggestedSeverity: 'high',
          suggestedOwner: 'HR',
          status: 'open',
          organizationId: 'org-1',
        }),
      }),
    );
  });

  it("never invents a suggestedOwner outside the organization's configured departments", async () => {
    setConceptClaims([
      makeClaim({
        id: 'c1',
        text: 'PTO carryover cap is 5 days.',
        chunk: { documentId: 'doc-1', document: { title: 'A' } },
      }),
      makeClaim({
        id: 'c2',
        text: 'PTO carryover cap is 10 days.',
        chunk: { documentId: 'doc-2', document: { title: 'B' } },
      }),
    ]);
    llm.completeJson.mockResolvedValue([
      {
        claimAIndex: 0,
        claimBIndex: 1,
        sharedParameter: 'PTO carryover cap in days',
        explanation: 'Different PTO carryover caps.',
        suggestedOwner: 'Marketing', // not in tenantPrisma.organization.findUnique's departments list
      },
    ]);

    await service.detectForConcept('concept-1', 'org-1');

    expect(tenantPrisma.contradiction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ suggestedOwner: null }),
      }),
    );
  });

  it('drops an invalid suggestedSeverity rather than persisting a made-up value', async () => {
    setConceptClaims([
      makeClaim({
        id: 'c1',
        text: 'PTO carryover cap is 5 days.',
        chunk: { documentId: 'doc-1', document: { title: 'A' } },
      }),
      makeClaim({
        id: 'c2',
        text: 'PTO carryover cap is 10 days.',
        chunk: { documentId: 'doc-2', document: { title: 'B' } },
      }),
    ]);
    llm.completeJson.mockResolvedValue([
      {
        claimAIndex: 0,
        claimBIndex: 1,
        sharedParameter: 'PTO carryover cap in days',
        explanation: 'Different PTO carryover caps.',
        suggestedSeverity: 'catastrophic', // not a valid severity
      },
    ]);

    await service.detectForConcept('concept-1', 'org-1');

    expect(tenantPrisma.contradiction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ suggestedSeverity: null }),
      }),
    );
  });

  it('does not create a duplicate contradiction for an already-recorded claim pair', async () => {
    setConceptClaims([
      makeClaim({
        id: 'c1',
        text: 'PTO carryover cap is 5 days.',
        chunk: { documentId: 'doc-1', document: { title: 'A' } },
      }),
      makeClaim({
        id: 'c2',
        text: 'PTO carryover cap is 10 days.',
        chunk: { documentId: 'doc-2', document: { title: 'B' } },
      }),
    ]);
    tenantPrisma.contradiction.findFirst.mockResolvedValue({ id: 'existing' });
    llm.completeJson.mockResolvedValue([
      {
        claimAIndex: 0,
        claimBIndex: 1,
        sharedParameter: 'PTO carryover cap in days',
        explanation: 'Different PTO carryover caps.',
      },
    ]);

    const created = await service.detectForConcept('concept-1', 'org-1');

    expect(created).toBe(0);
    expect(tenantPrisma.contradiction.create).not.toHaveBeenCalled();
  });

  it('returns 0 and swallows the error when the LLM call throws', async () => {
    setConceptClaims([
      makeClaim({
        id: 'c1',
        text: 'First claim.',
        chunk: { documentId: 'doc-1', document: { title: 'A' } },
      }),
      makeClaim({
        id: 'c2',
        text: 'Second claim.',
        chunk: { documentId: 'doc-2', document: { title: 'B' } },
      }),
    ]);
    llm.completeJson.mockRejectedValue(new Error('LLM unavailable'));

    const created = await service.detectForConcept('concept-1', 'org-1');

    expect(created).toBe(0);
    expect(tenantPrisma.contradiction.create).not.toHaveBeenCalled();
  });
});
