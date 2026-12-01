import { Entity, Column, PrimaryGeneratedColumn, Index } from 'typeorm';

/**
 * GA4 direct sessions on pages that also took Reddit traffic the same day.
 *
 * Links shared inside Reddit comments and sub-threads often arrive with no
 * referrer, so GA4 files them under (direct) instead of reddit.com. This table
 * is the input to the Reddit tab's estimated-direct figure; the estimate itself
 * (sessions ÷ ratio) is applied at read time so the ratio can change without a
 * re-sync.
 *
 * Kept out of traffic_page_daily on purpose: that table is documented and read
 * (overview span, MCP) as platform-only, and direct rows would leak into it.
 */
@Entity('reddit_direct_page_daily')
export class RedditDirectPageDaily {
  @PrimaryGeneratedColumn()
  id: number;

  @Index({ unique: true })
  @Column({ unique: true })
  dimensionHash: string;

  @Index()
  @Column({ type: 'date' })
  date: string;

  @Column({ type: 'text' })
  pagePath: string;

  @Column({ type: 'int', default: 0 })
  redditSessions: number;

  @Column({ type: 'int', default: 0 })
  directSessions: number;

  @Column({ type: 'int', default: 0 })
  directPageviews: number;
}
