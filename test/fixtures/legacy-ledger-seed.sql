-- Pre-Phase-2 (migration 012) data: a funded wallet with an open bet, a settled bet, a paid and a pending withdrawal, and two deposits.
-- Used by test/ledgerMigration.postgres.test.js to prove migration 013 converts real old-shape data.
INSERT INTO users (id,name,created_at) VALUES ('u1','U One',now()),('u2','U Two',now());
INSERT INTO wallets VALUES ('wallet-u1','u1','ETB',100000+5000-1000-2000+4000-3000-1500,100000);
INSERT INTO wallets VALUES ('wallet-u2','u2','ETB',100000,100000);
INSERT INTO events (id,provider,provider_event_id,home_team,away_team,status) VALUES ('e1','p','pe1','H','A','scheduled');
INSERT INTO markets (id,event_id,type,status) VALUES ('m1','e1','MATCH_RESULT','open');
INSERT INTO selections (id,market_id,outcome,label) VALUES ('s1','m1','home','H');
INSERT INTO quotes (id,selection_id,version,odds,quoted_at,expires_at) VALUES ('q1','s1',1,2.0,now(),now());
INSERT INTO bets (id,user_id,event_id,quote_id,idempotency_key,outcome,odds,stake_minor,potential_return_minor,status,accepted_at,updated_at) VALUES
 ('b-open','u1','e1','q1','k1','home',2.0,1000,2000,'accepted','2026-01-01T10:00:00Z','2026-01-01T10:00:00Z'),
 ('b-won','u1','e1','q1','k2','home',2.0,2000,4000,'won','2026-01-01T09:00:00Z','2026-01-01T11:00:00Z');
INSERT INTO ledger_entries (id,wallet_id,bet_id,type,amount_minor,balance_after_minor,created_at) VALUES
 ('l1','wallet-u1',NULL,'deposit',5000,105000,'2026-01-01T08:00:00Z'),
 ('l2','wallet-u1','b-won','bet_stake',-2000,103000,'2026-01-01T09:00:00Z'),
 ('l3','wallet-u1','b-open','bet_stake',-1000,102000,'2026-01-01T10:00:00Z'),
 ('l4','wallet-u1','b-won','winnings',4000,106000,'2026-01-01T11:00:00Z'),
 ('l5','wallet-u1',NULL,'withdrawal_pending',-3000,103000,'2026-01-01T12:00:00Z'),
 ('l6','wallet-u1',NULL,'withdrawal_pending',-1500,101500,'2026-01-01T13:00:00Z');
INSERT INTO settlements VALUES ('set1','b-won','won',4000,'x','2026-01-01T11:00:00Z');
INSERT INTO chapa_payment_intents (id,user_id,tx_ref,idempotency_key,direction,amount_minor,status,funds_reserved) VALUES
 ('i-dep','u1','ref1','ik1','deposit',5000,'success',false),
 ('i-wd1','u1','ref2','ik2','withdrawal',3000,'pending',true),
 ('i-wd2','u1','ref3','ik3','withdrawal',1500,'success',true),
 ('i-dep2','u1','ref4','ik4','deposit',700,'pending',false),
 ('i-wd3','u2','ref5','ik5','withdrawal',200,'failed',false);
