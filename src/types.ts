export interface AddressQuery {
  city: string;
  street?: string;
  building?: string;
}

export interface RawSchedulePayload {
  source: string;
  fetchedAt: string;
  body: string;
}

export interface NormalizedOutage {
  className: string;
  timeSlot: string;
  date?: string; // Date from <div class="date"> span[rel="date"] (e.g., "26.11.25")
  line?: string; // Power line label for multi-line houses (e.g., "Лінія 1 (Черга 3.2)")
}

/** Outage happening right now (emergency or planned works), from #showCurOutage */
export interface CurrentOutage {
  reason?: string; // e.g. "Аварійні ремонтні роботи"
  start?: string; // e.g. "15:00 05.12.2026"
  end?: string; // Estimated restoration, e.g. "до 23:00 05.12.2026"
  text: string; // Full block text, used when the fields above cannot be extracted
}

export interface PersistedSchedules {
  updateDate?: string; // Date from <span class="update">
  address: {
    city: string;
    street: string;
    building: string;
    queue?: string; // Queue from <div id="group-name">
  };
  outages: NormalizedOutage[];
  currentOutage?: CurrentOutage;
  source?: "fallback"; // Set when the schedule came from the alternative source
  notice?: string; // Warning text published by the alternative source
}

export interface MergedOutagePeriod {
  startTime: string; // Format: "HH:MM"
  endTime: string; // Format: "HH:MM"
  date?: string; // Date from schedule (e.g., "26.11.25")
  line?: string; // Power line label for multi-line houses
}

export interface ProcessedSchedule {
  updateDate?: string;
  address: {
    city: string;
    street: string;
    building: string;
    queue?: string;
  };
  periods: MergedOutagePeriod[];
  currentOutage?: CurrentOutage;
  source?: "fallback"; // Set when the schedule came from the alternative source
  notice?: string; // Warning text published by the alternative source
}

