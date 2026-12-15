CREATE TABLE IF NOT EXISTS shadow_branch (
 name text PRIMARY KEY, state jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS shadow_event (
 branch text REFERENCES shadow_branch, key text, request text NOT NULL,
 response jsonb NOT NULL, recorded timestamptz DEFAULT now(),
 PRIMARY KEY(branch,key)
);
CREATE TABLE IF NOT EXISTS shadow_outbox (
 branch text REFERENCES shadow_branch, candidate text, action text NOT NULL,
 delivered timestamptz, PRIMARY KEY(branch,candidate)
);
CREATE TABLE IF NOT EXISTS shadow_inbox (
 branch text REFERENCES shadow_branch, delivery uuid, received timestamptz DEFAULT now(),
 processed timestamptz, PRIMARY KEY(branch,delivery)
);
