/**
 * Weekly Summary Scheduler
 *
 * Schedules the weekly summary post for Saturdays at 10:30am ET.
 */

import { postWeeklySummary } from './dailySummary.js';

// 10:30am ET in 24-hour format
const TARGET_HOUR = 10;
const TARGET_MINUTE = 30;
const TARGET_DAY_OF_WEEK = 6; // Saturday (0 = Sunday, 6 = Saturday)

let scheduledTimer: NodeJS.Timeout | null = null;
let isRunning = false;
let lastPostedAt: Date | null = null;

// Formatter for checking ET date/time from any UTC date
const etFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

/**
 * Find the UTC time that corresponds to TARGET_HOUR:TARGET_MINUTE ET on a given day
 * Handles DST transitions correctly by checking the actual hour in ET
 */
function getTargetTimeForDay(year: number, month: number, day: number): Date {
  // Start with rough estimate assuming -5 offset (EST)
  let targetDate = new Date(Date.UTC(year, month - 1, day, TARGET_HOUR + 5, TARGET_MINUTE, 0, 0));

  // Check what hour this actually is in ET
  const parts = etFormatter.formatToParts(targetDate);
  const etHour = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10);

  // Adjust if needed (handles DST - if it's EDT we need to subtract an hour)
  if (etHour !== TARGET_HOUR) {
    const diff = TARGET_HOUR - etHour;
    targetDate = new Date(targetDate.getTime() + diff * 60 * 60 * 1000);
  }

  return targetDate;
}

/**
 * Get the next Saturday at 10:30am ET as a Date object
 */
function getNextSaturdayET(): Date {
  const now = new Date();

  // Get current date in ET
  const etString = now.toLocaleString('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  // Parse ET date
  const [datePart] = etString.split(', ');
  const [month, day, year] = datePart!.split('/').map(Number);

  // Get current day of week in ET (0 = Sunday)
  const etDayOfWeek = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' })).getDay();

  // Calculate days until next Saturday
  let daysUntilSaturday = (TARGET_DAY_OF_WEEK - etDayOfWeek + 7) % 7;

  // If today is Saturday, check if the target time has passed
  if (daysUntilSaturday === 0) {
    const todayTarget = getTargetTimeForDay(year!, month!, day!);
    if (todayTarget.getTime() <= now.getTime()) {
      daysUntilSaturday = 7; // Next Saturday
    }
  }

  // Get the target Saturday's date in ET
  const targetDate = new Date(now.getTime() + daysUntilSaturday * 24 * 60 * 60 * 1000);
  const targetET = targetDate.toLocaleString('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour12: false,
  });
  const [targetDatePart] = targetET.split(', ');
  const [tMonth, tDay, tYear] = targetDatePart!.split('/').map(Number);

  return getTargetTimeForDay(tYear!, tMonth!, tDay!);
}

/**
 * Schedule the next weekly summary post
 */
function scheduleNext(): void {
  const nextRun = getNextSaturdayET();
  const msUntilRun = nextRun.getTime() - Date.now();

  // Format for logging
  const etString = nextRun.toLocaleString('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });

  const hoursUntil = Math.round(msUntilRun / (1000 * 60 * 60) * 10) / 10;

  console.log(`[WeeklySummaryScheduler] Next post scheduled for ${etString} ET (in ${hoursUntil} hours)`);

  scheduledTimer = setTimeout(async () => {
    if (isRunning) {
      console.log('[WeeklySummaryScheduler] Already running, skipping');
      scheduleNext();
      return;
    }

    isRunning = true;
    console.log('[WeeklySummaryScheduler] Running weekly summary...');

    try {
      const result = await postWeeklySummary();
      if (result.success) {
        lastPostedAt = new Date();
        console.log(`[WeeklySummaryScheduler] Weekly summary posted successfully`);
      } else {
        console.error(`[WeeklySummaryScheduler] Failed to post: ${result.error}`);
      }
    } catch (error) {
      console.error('[WeeklySummaryScheduler] Error:', error);
    } finally {
      isRunning = false;
      scheduleNext();
    }
  }, msUntilRun);
}

/**
 * Start the weekly summary scheduler
 */
export function startWeeklySummaryScheduler(): void {
  if (process.env.SKIP_WEEKLY_SUMMARY === 'true') {
    console.log('[WeeklySummaryScheduler] Disabled (SKIP_WEEKLY_SUMMARY=true)');
    return;
  }

  console.log('[WeeklySummaryScheduler] Starting...');
  scheduleNext();
}

/**
 * Stop the weekly summary scheduler
 */
export function stopWeeklySummaryScheduler(): void {
  if (scheduledTimer) {
    clearTimeout(scheduledTimer);
    scheduledTimer = null;
  }
  console.log('[WeeklySummaryScheduler] Stopped');
}

/**
 * Manually trigger a weekly summary
 */
export async function triggerWeeklySummary(): Promise<{ success: boolean; tweetId?: string; error?: string }> {
  if (isRunning) {
    return { success: false, error: 'Already running' };
  }

  isRunning = true;
  try {
    const result = await postWeeklySummary();
    if (result.success) {
      lastPostedAt = new Date();
      if (scheduledTimer) {
        clearTimeout(scheduledTimer);
        scheduleNext();
      }
    }
    return result;
  } finally {
    isRunning = false;
  }
}

/**
 * Get scheduler status
 */
export function getWeeklySchedulerStatus(): {
  running: boolean;
  nextRun: Date | null;
  nextRunFormatted: string | null;
} {
  if (!scheduledTimer) {
    return { running: false, nextRun: null, nextRunFormatted: null };
  }

  const nextRun = getNextSaturdayET();
  const nextRunFormatted = nextRun.toLocaleString('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });

  return {
    running: isRunning,
    nextRun,
    nextRunFormatted: `${nextRunFormatted} ET`,
  };
}
