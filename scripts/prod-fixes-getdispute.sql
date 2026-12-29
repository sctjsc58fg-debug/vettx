SELECT id FROM "Dispute" WHERE id LIKE 'fixdsp%' LIMIT 1;
SELECT correlationId, status, attempts, "payloadHash" IS NOT NULL AS has_hash FROM "SignerBroadcast" WHERE correlationId LIKE 'fix%' ORDER BY "createdAt";
