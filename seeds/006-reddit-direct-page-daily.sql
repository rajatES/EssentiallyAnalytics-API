-- Direct-traffic input for the Reddit tab's "Direct Traffic (estimated)" section.
-- One row per (date, page) for pages that took Reddit traffic that day, with the
-- GA4 (direct) sessions that landed on the same page that day.
--
-- Run by hand BEFORE deploying the matching API build on any environment where
-- DB_SYNC is off:
--
--   docker exec -i social_postgres psql -U postgres -d social_studio_db \
--     < seeds/006-reddit-direct-page-daily.sql
--
-- Then backfill history (the daily cron only covers the last 3 days):
--
--   POST /v1/analytics/sync/reddit-direct?days=120
--
-- Safe to re-run: every statement is IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS reddit_direct_page_daily (
  id                SERIAL PRIMARY KEY,
  "dimensionHash"   VARCHAR NOT NULL,
  date              DATE NOT NULL,
  "pagePath"        TEXT NOT NULL,
  "redditSessions"  INTEGER NOT NULL DEFAULT 0,
  "directSessions"  INTEGER NOT NULL DEFAULT 0,
  "directPageviews" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "UQ_reddit_direct_page_daily_dimensionHash" UNIQUE ("dimensionHash")
);

CREATE INDEX IF NOT EXISTS "IDX_reddit_direct_page_daily_date"
  ON reddit_direct_page_daily (date);
