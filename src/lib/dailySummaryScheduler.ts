/**
 * Daily Summary Scheduler
 *
 * Schedules the daily summary post for 4:20pm ET every day.
 */

import { postDailySummary } from './dailySummary.js';

// 10:30am ET in 24-hour format
const TARGET_HOUR = 10;
const TARGET_MINUTE = 30;

let scheduledTimer: NodeJS.Timeout | null = null;
let isRunning = false;
let lastPostedAt: Date | null = null;

// Formatter for checking ET hour from any UTC date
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
 * Get the next 4:20pm ET as a Date object
 */
function getNext420ET(): Date {
  const now = new Date();

  // Get current date in ET
  const etString = now.toLocaleString('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour12: false,
  });

  // Parse ET date
  const [datePart] = etString.split(', ');
  const [month, day, year] = datePart!.split('/').map(Number);

  // Get target time for today
  let targetDate = getTargetTimeForDay(year!, month!, day!);

  // If target time has passed today, get tomorrow's target time
  if (targetDate.getTime() <= now.getTime()) {
    // Get tomorrow's date in ET
    const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    const tomorrowET = tomorrow.toLocaleString('en-US', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour12: false,
    });
    const [tomorrowDatePart] = tomorrowET.split(', ');
    const [tMonth, tDay, tYear] = tomorrowDatePart!.split('/').map(Number);
    targetDate = getTargetTimeForDay(tYear!, tMonth!, tDay!);
  }

  return targetDate;
}

/**
 * Schedule the next daily summary post
 */
function scheduleNext(): void {
  const nextRun = getNext420ET();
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

  console.log(`[DailySummaryScheduler] Next post scheduled for ${etString} ET (in ${hoursUntil} hours)`);

  scheduledTimer = setTimeout(async () => {
    if (isRunning) {
      console.log('[DailySummaryScheduler] Already running, skipping');
      scheduleNext();
      return;
    }

    isRunning = true;
    console.log('[DailySummaryScheduler] Running daily summary...');

    try {
      const result = await postDailySummary({ updateSnapshot: true });
      if (result.success) {
        lastPostedAt = new Date();
        console.log(`[DailySummaryScheduler] Daily summary posted successfully`);
      } else {
        console.error(`[DailySummaryScheduler] Failed to post: ${result.error}`);
      }
    } catch (error) {
      console.error('[DailySummaryScheduler] Error:', error);
    } finally {
      isRunning = false;
      scheduleNext();
    }
  }, msUntilRun);
}

/**
 * Start the daily summary scheduler
 */
export function startDailySummaryScheduler(): void {
  if (process.env.SKIP_DAILY_SUMMARY === 'true') {
    console.log('[DailySummaryScheduler] Disabled (SKIP_DAILY_SUMMARY=true)');
    return;
  }

  // Check if we should skip today's post (e.g., already posted manually)
  // Set SKIP_DAILY_SUMMARY_UNTIL to an ISO date string to skip until that time
  const skipUntil = process.env.SKIP_DAILY_SUMMARY_UNTIL;
  if (skipUntil) {
    const skipUntilDate = new Date(skipUntil);
    if (!isNaN(skipUntilDate.getTime())) {
      if (skipUntilDate > new Date()) {
        lastPostedAt = new Date(); // Pretend we just posted to skip next occurrence
        console.log(`[DailySummaryScheduler] Skipping until ${skipUntilDate.toISOString()} (SKIP_DAILY_SUMMARY_UNTIL)`);
      } else {
        // Skip date has passed - env var is now stale and can be removed
        console.log(`[DailySummaryScheduler] SKIP_DAILY_SUMMARY_UNTIL=${skipUntil} has passed, ignoring (you can unset this env var)`);
      }
    }
  }

  console.log('[DailySummaryScheduler] Starting...');
  scheduleNext();
}

/**
 * Stop the daily summary scheduler
 */
export function stopDailySummaryScheduler(): void {
  if (scheduledTimer) {
    clearTimeout(scheduledTimer);
    scheduledTimer = null;
  }
  console.log('[DailySummaryScheduler] Stopped');
}

/**
 * Manually trigger a daily summary (for testing)
 */
export async function triggerDailySummary(): Promise<{ success: boolean; tweetId?: string; error?: string }> {
  if (isRunning) {
    return { success: false, error: 'Already running' };
  }

  isRunning = true;
  try {
    const result = await postDailySummary();
    if (result.success) {
      lastPostedAt = new Date();
      // Re-schedule to skip today's 4:20pm if needed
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
export function getSchedulerStatus(): {
  running: boolean;
  nextRun: Date | null;
  nextRunFormatted: string | null;
} {
  if (!scheduledTimer) {
    return { running: false, nextRun: null, nextRunFormatted: null };
  }

  const nextRun = getNext420ET();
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
