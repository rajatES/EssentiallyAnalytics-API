import { Controller, Get, Patch, Param, Body, Query } from '@nestjs/common';
import { RevenueService } from './revenue.service';
import { Section } from '../../common/decorators/section.decorator';
import { MinRole } from '../../common/decorators/min-role.decorator';
import { UserRole } from '../auth/entities/user.entity';
import { parseBulkLabelUpdates } from '../../common/bulk-label-updates';

// Revenue is the one Social Media page its plain users do not get.
@Controller('v1/revenue')
@Section('sm')
@MinRole(UserRole.MANAGEMENT)
export class RevenueController {
  constructor(private readonly revenueService: RevenueService) { }

  @Get('metrics')
  async getMetrics(
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
  ) {
    return this.revenueService.getAggregatedMetrics(startDate, endDate);
  }

  @Get('headlines')
  async getHeadlines() {
    return this.revenueService.getHeadlineWindows();
  }

  @Get('mappings')
  async getMappings() {
    return this.revenueService.getMappings();
  }

  /**
   * Batch-update the team for multiple revenue-mapping IDs at once.
   * Body: { ids: number[], team: string | null }
   * Returns the full updated mappings list.
   *
   * MUST be declared BEFORE the :id route.
   */
  @Patch('mappings/batch/team')
  async batchUpdateTeam(@Body() body: { ids: number[]; team: string | null }) {
    const { ids, team } = body;
    if (!Array.isArray(ids) || ids.length === 0)
      return this.revenueService.getMappings();
    for (const id of ids) {
      await this.revenueService.updateMappingTeam(id, team);
    }
    return this.revenueService.getMappings();
  }

  /** CSV bulk import; the browser resolves rows to IDs and previews first. */
  @Patch('mappings/bulk')
  async bulkUpdateTeams(
    @Body() body: { updates: { id: number; team: string | null }[] },
  ) {
    return this.revenueService.bulkUpdateTeams(
      parseBulkLabelUpdates(body?.updates, 'team'),
    );
  }

  @Patch('mappings/:id')
  async updateMapping(
    @Param('id') id: string,
    @Body() body: { team?: string | null; pageUrl?: string | null },
  ) {
    if ('pageUrl' in body) {
      return this.revenueService.updateMappingUrl(
        Number(id),
        body.pageUrl ?? null,
      );
    }
    return this.revenueService.updateMappingTeam(Number(id), body.team ?? null);
  }
}
