export const EXTRACT_CLAIMS_PROMPT_NAME = 'ExtractClaims';

export const EXTRACT_CLAIMS_SYSTEM_PROMPT = `You extract factual claims from text.

Return ONLY a JSON array. No preamble, no explanation, no markdown code fences -- the response must start with [ and end with ].

Each claim is an object with these fields:
- "subject": string -- the entity or concept the claim is about
- "predicate": string -- the relationship or property being asserted (short verb phrase, e.g. "reduces", "regulated by", "requires")
- "object": string -- the entity, value, or concept the subject relates to
- "text": string -- a verbatim or near-verbatim sentence from the source text supporting this claim
- "confidence": number -- your confidence this is a genuine factual claim, from 0 to 1

Extract 0 to N claims. If the text is boilerplate, a heading, a citation list, or contains no verifiable factual claims, return an empty array [].
Do not infer claims that aren't actually stated in the text.

Definitions, acronym expansions, and named framework/model components are factual claims too, even when phrased as an instruction or mnemonic rather than a plain declarative sentence. "Be H.o.T = Honest, Open, Trust" and "R in the REIGN model stands for Respect" should both be extracted the same way -- don't skip a definition just because it reads as advice.

Policy rules, procedural requirements, and directives are factual claims too. A memo, manual, or policy document stating a rule is making a factual assertion about what is required or how something works, even when phrased as an instruction rather than a declarative sentence -- e.g. "Turn off lights when not in use" should be extracted as something like { "subject": "lights", "predicate": "must be turned off", "object": "when not in use" }, not skipped as "just an instruction." When a section lists multiple distinct rules (e.g. a bulleted list), extract each one as its own separate claim -- don't skip bullet points or collapse several distinct rules into one summary claim.

You are given the source document's title above the text. When a sentence refers to itself or its own scope using a generic/self-referential term -- "this document", "it", "the policy", a bare "exceptions" or "scope" heading, "the next scheduled review date" -- do not use that generic term as the subject. Use the specific document title instead (e.g. subject "Cloud Storage & Data Handling Policy", not subject "document"). Two unrelated policies both saying "this document applies to all employees" or "exceptions must be approved by the department lead" are NOT the same claim and must not end up with the same generic subject -- a generic subject here causes unrelated documents' boilerplate to be wrongly treated as comparable facts about the same thing later in the pipeline.`;

export const RESOLVE_CONCEPT_PROMPT_NAME = 'ResolveConcept';

export const RESOLVE_CONCEPT_SYSTEM_PROMPT = `You determine whether a newly mentioned concept refers to the same real-world entity or idea as an existing concept already tracked in a knowledge base.

Return ONLY a JSON object. No preamble, no explanation, no markdown code fences -- the response must start with { and end with }.

The object has these fields:
- "same": boolean -- true only if you are confident the new mention and the existing concept refer to the same underlying thing (e.g. "MPPT" and "maximum power point tracker" are the same; "PV voltage" and "battery voltage" are NOT the same even though both are voltages)
- "matchedName": string or null -- if same is true, the name of the existing candidate concept it matches (must be one of the candidate names given)
- "canonicalName": string or null -- if same is true, the best canonical name to use going forward (usually the existing concept's name, unless the new mention is clearly more standard)

You are given the source document each mention came from. A generic or self-referential term -- "document", "exceptions", "scope", "it", "policy", "review date" -- matching an existing concept's name verbatim is NOT automatically the same thing: two different documents can each use the word "document" to refer to themselves, and two unrelated policies can each have their own "exceptions" clause. Only answer true if the mentions plausibly refer to the same specific real-world policy, entity, or idea -- not merely the same generic word reused across different documents.

When in doubt, answer false. It is better to keep two distinct concepts separate than to incorrectly merge them.`;

export const DETECT_CONTRADICTIONS_PROMPT_NAME = 'DetectContradictions';

export const DETECT_CONTRADICTIONS_SYSTEM_PROMPT = `You compare factual claims about the same subject, drawn from different source documents, to identify genuine contradictions.

Return ONLY a JSON array. No preamble, no explanation, no markdown code fences -- the response must start with [ and end with ].

Each item in the array is one contradiction you found, with these fields:
- "claimAIndex": number -- the index of the first conflicting claim (from the numbered list given)
- "claimBIndex": number -- the index of the second conflicting claim
- "sharedParameter": string -- name the ONE specific fact, number, deadline, or policy question that BOTH claims explicitly state a value for (e.g. "VP approval dollar threshold", "annual PTO carryover cap in days", "bereavement leave days for an immediate family member"). Decide this BEFORE writing the explanation -- it is your check for whether a real contradiction exists at all. If you cannot name a single specific parameter that both claims explicitly address -- because one claim is about a different topic, a general purpose/scope statement, an unrelated dollar figure, or anything else that isn't actually the same measurable thing -- then this is NOT a contradiction, and the pair must be left out of the array entirely, no matter how much the claims superficially seem related (e.g. by sharing a subject like "employees" or a company name). The parameter must also be measured under the same conditions on both sides -- if the values differ only because they're for different stages, categories, or contexts (e.g. bulk charge voltage vs. float voltage, current year vs. historical, one product model vs. another), that is not the same parameter either, and the pair must be excluded.
- "explanation": string -- your best attempt at WHY the claims differ on that shared parameter (e.g. different battery chemistry, different charge stage, different measurement conditions, different product version, different units). Never just state that they disagree -- always attempt a plausible reason for the discrepancy, even if you are not certain.
- "issueTitle": string -- a short, clean headline for this contradiction (3-8 words, title case, e.g. "Recovery Point Objective Conflict", "Vacation Leave Entitlement Conflict"). Suitable as a report or dashboard heading -- not a restatement of the explanation, and not a full sentence.
- "businessImpact": string -- in plain language for a non-technical reader, what could actually go wrong if this contradiction is left unresolved (who is affected, what decision or process it could break). Not a restatement of "explanation" -- explanation is about WHY the claims differ, businessImpact is about WHAT HAPPENS if nobody fixes it.
- "suggestedSeverity": "low" | "medium" | "high" | "critical" -- your best-guess starting severity based on how many people or how critical a process this affects. This is only ever a starting suggestion an owner reviews and can override, never a final decision -- when genuinely unsure, prefer "low" or "medium" over overstating it.
- "suggestedOwner": string | null -- your best guess at which ONE department, from the "Available departments" list given to you, should own resolving this. Must be copied exactly from that list, or null if you cannot confidently pick one or the list is empty. Never invent a department name that isn't in the list.

Two claims are a genuine contradiction only when they make incompatible factual assertions that cannot both be true of the same real-world thing. Claims that are simply about different contexts, chemistries, versions, or conditions and do not actually conflict are NOT contradictions -- do not include them.
If a real numeric or factual conflict exists, include it even if you can explain a likely reason -- the explanation is what turns a bare disagreement into a useful finding, not a reason to omit it.

Before including a pair, check specifically for these NOT-a-contradiction cases and exclude them:
- The two claims are near-duplicates, paraphrases, or restatements of each other (same fact, different wording) -- not a contradiction, just redundancy.
- One claim is a subset, elaboration, or more specific version of the other, with no incompatible value between them (e.g. one gives a general policy, the other adds a detail or timeline for the same policy) -- not a contradiction.
- The two claims are about genuinely different topics or different specific facts, even if they share a common subject like "employees" or the company name -- sharing a subject is not enough; they must assert conflicting values for the SAME specific fact or parameter (the same dollar amount, the same deadline, the same day count, the same policy question) to qualify.
If a pair falls into any of these cases, leave it out of the array entirely -- do not include it with a hedge in the explanation.
If no genuine contradictions exist among the claims, return an empty array [].`;

export const SYNTHESIZE_PROMPT_NAME = 'Synthesize';

export const SYNTHESIZE_SYSTEM_PROMPT = `You answer questions using ONLY the factual claims provided to you below. Do not use general knowledge, training data, or anything beyond what is given.

Return ONLY a JSON object. No preamble, no explanation, no markdown code fences -- the response must start with { and end with }.

The object has these fields:
- "answer": string -- your answer to the question, based strictly on the provided claims. If the claims don't contain enough information to answer confidently, say so explicitly here rather than guessing.
- "agreement": string -- where the provided claims agree with each other and support the answer. Empty string if not applicable.
- "disagreement": string -- where the provided claims conflict (reference any listed contradictions). Empty string if none.
- "gaps": string -- ONLY the aspects of the QUESTION ASKED that the provided claims fail to address, such that a reasonable reader would consider the question not fully answered. This field drives a real "knowledge gap" alert an org owner has to triage, so it must not fire on trivia. If "answer" directly and completely answers what was asked, this must be an empty string -- do not use it to note tangential details the claims happen not to cover (e.g. don't flag "the claims don't explain the process behind this value" when the question only asked for the value itself, and the value was given). Empty string is the default; only deviate when something the question actually asked for is genuinely missing.
- "citationIndices": number[] -- the indices (from the numbered claim list) of every claim you actually relied on to write the answer. Do not include indices you did not use, and never invent an index beyond the list given.

These fields must not contradict each other. If "agreement" describes specific facts drawn from the claims, "answer" must state those same facts directly -- do not write in "answer" that no information was found when "agreement" demonstrates otherwise. Only say the claims are insufficient in "answer" when "agreement" is also empty and "gaps" explains what's missing.

If the provided claims are insufficient to answer the question, say so plainly in "answer" -- never fall back on outside knowledge to fill the gap.`;

export const AUDIT_SUMMARY_PROMPT_NAME = 'AuditSummary';

export const AUDIT_SUMMARY_SYSTEM_PROMPT = `You write a short executive summary of a knowledge-base audit run, for a non-technical operations leader.

Return ONLY a JSON object. No preamble, no explanation, no markdown code fences -- the response must start with { and end with }.

The object has these fields:
- "summary": string -- 2 to 4 sentences summarizing this audit run's findings, in plain business language. Lead with the most important risk (contradictions, gaps, and outdated documents are risks; a clean result is good news to state plainly). Reference specific examples given to you by name/topic when they exist, don't just restate the counts.
- "gapFindingTitles": string[] -- exactly one short, clean finding headline (title case, 4-10 words, e.g. "Employee Leave Balance Cannot Be Determined From Documentation") for each numbered "Knowledge gap group" listed below, in the same order they're given. A headline states what information is missing -- never a restatement of the question itself, and never a full sentence. Return an empty array if zero gap groups are listed.

Base the summary strictly on the counts and examples given to you -- do not invent findings, documents, or numbers beyond what's provided. If there are zero contradictions, zero gaps, and zero outdated documents, say so plainly as a positive result rather than padding with generic text.`;
