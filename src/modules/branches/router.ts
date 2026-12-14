import { asc } from 'drizzle-orm';
import { Router } from 'express';
import type { AppContext } from '../../context.js';
import { branches } from '../../db/schema/index.js';
import { allowsPickup } from './pickup.js';

// Keep the official name and street address intact for map searches.
// Match the original copy exactly so updated hours or directions always win.
const khmerBranchCopy = new Map([
  ['Sonthormuk', 'សន្ធរម៉ុក'],
  ['Sen Sok', 'សែនសុខ'],
  ['Chomkadong', 'ចម្ការដូង'],
  ['8:30 AM – 8:30 PM Daily', 'រាល់ថ្ងៃ ពីម៉ោង ៨:៣០ ព្រឹក ដល់ម៉ោង ៨:៣០ យប់'],
  ['200m south of Sonthormuk High School junction', 'ចម្ងាយ ២០០ ម៉ែត្រពីស្តុបវិទ្យាល័យសន្ធរម៉ុក ឆ្ពោះទៅទិសខាងត្បូង'],
  ['Minutes from Sen Sok 7v7 pitches & AEON Mall 2 corridor', 'នៅជិតទីលានបាល់ទាត់ ៧ នាក់នៅសែនសុខ និងតំបន់ផ្សារអ៊ីអន ២'],
  ['Opposite Prey Sa Sports Complex entrance', 'ទល់មុខច្រកចូលមជ្ឈមណ្ឌលកីឡាព្រៃស'],
]);

export function branchesRouter(ctx: AppContext): Router {
  const router = Router();

  router.get('/branches', async (req, res) => {
    const localize = (value: string) => req.query.lang === 'km' ? khmerBranchCopy.get(value) ?? value : value;
    const rows = await ctx.database.db.select().from(branches).orderBy(asc(branches.sort));
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json({
      branches: rows.map((b) => ({
        id: b.id,
        name: b.name,
        shortName: localize(b.shortName),
        address: b.address,
        district: b.district,
        phone: b.phoneE164,
        telegram: b.telegram,
        hours: b.hours && localize(b.hours),
        landmarks: b.landmarks && localize(b.landmarks),
        lat: b.lat,
        lng: b.lng,
        pickupEnabled: allowsPickup(b, ctx.config.pickupPilotBranchId),
      })),
    });
  });

  return router;
}
