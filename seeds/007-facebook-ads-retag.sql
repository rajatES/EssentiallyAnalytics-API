-- Moves Facebook paid-ad traffic (live since 2026-11-24) out of the organic
-- Facebook platform by re-tagging its stored source 'facebook' -> 'facebook-ads'.
-- New syncs re-tag at ingest (isFacebookPaidAd in common/traffic-platforms.ts);
-- this fixes the rows stored before that.
--
-- Run by hand BEFORE deploying the matching API build:
--
--   docker exec -i social_postgres psql -U postgres -d social_studio_db \
--     < seeds/007-facebook-ads-retag.sql
--
-- Then, after the deploy, rebuild the landing-page table back to 2026-11-24 (its
-- sync now replaces each day it covers, so no migration is needed for it):
--
--   POST /v1/analytics/sync/pages?days=10
--
-- Safe to re-run: the second run finds nothing left to move.

BEGIN;

-- traffic_daily has medium + campaign, so the rule is exact. dimensionHash must
-- match the API's md5('date|source|medium|campaign'). ON CONFLICT DO NOTHING
-- keeps a row an already-deployed sync wrote for the same key — that row is the
-- same traffic, re-tagged at ingest.
WITH moved AS (
  DELETE FROM traffic_daily
  WHERE LOWER(TRIM("utmSource")) = 'facebook'
    AND LOWER(TRIM("utmMedium")) IN ('social', 'paid-traffic', 'paid', 'cpc', 'paid_social', 'paidsocial')
    AND POSITION('trueanthem' IN LOWER("utmCampaign")) = 0
  RETURNING *
)
INSERT INTO traffic_daily (
  "dimensionHash", date, "utmSource", "utmMedium", "utmCampaign",
  sessions, pageviews, users, "newUsers", "recurringUsers",
  "identifiedUsers", "eventCount", "engagementRate"
)
SELECT
  md5(TO_CHAR(date, 'YYYY-MM-DD') || '|facebook-ads|' || "utmMedium" || '|' || "utmCampaign"),
  date, 'facebook-ads', "utmMedium", "utmCampaign",
  SUM(sessions), SUM(pageviews), SUM(users), SUM("newUsers"), SUM("recurringUsers"),
  SUM("identifiedUsers"), SUM("eventCount"), AVG("engagementRate")
FROM moved
GROUP BY date, "utmMedium", "utmCampaign"
ON CONFLICT ("dimensionHash") DO NOTHING;

-- traffic_country_daily has no medium, so this moves every 'facebook' row from
-- the day ads started. The only organic traffic under that exact source is
-- TrueAnthem (~50 sessions/month), which is mislabelled as ads for those days.
WITH moved AS (
  DELETE FROM traffic_country_daily
  WHERE LOWER(TRIM("utmSource")) = 'facebook'
    AND date >= DATE '2026-11-24'
  RETURNING *
)
INSERT INTO traffic_country_daily ("dimensionHash", date, "utmSource", country, sessions)
SELECT
  md5(TO_CHAR(date, 'YYYY-MM-DD') || '|facebook-ads|' || country),
  date, 'facebook-ads', country, SUM(sessions)
FROM moved
GROUP BY date, country
ON CONFLICT ("dimensionHash") DO NOTHING;

COMMIT;
