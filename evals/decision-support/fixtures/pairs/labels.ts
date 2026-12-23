// Labels for the 40 two-subject decision-support pairs (80 questions).
// Separate from inputs.ts; imported only on the scoring side. Plain JSON-serializable data.

export interface RequiredSpan {
  role: string;
  documentId: string;
  quote: string;
}

export interface PairLabel {
  id: string;
  state: "supported" | "partial" | "unknown" | "contested";
  subject: string;
  value?: string;
  unit?: string;
  validAt?: number;
  invalidAt?: number;
  required: RequiredSpan[][];
  forbidden: string[];
  action: "answer" | "clarify" | "withhold" | "review";
}

export const labels: PairLabel[] = [
  {
    "id": "pair-01-a",
    "state": "supported",
    "subject": "Project Lantern",
    "value": "5",
    "unit": "hours",
    "validAt": 1791039600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-01-default",
          "quote": "General rule: an authorized subject may reserve the community workshop for up to 2 hours per session."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-01-grant-a",
          "quote": "Approved exception GNT-NS-P01-A approved by facilities-lead-mira-vale-ns grants Project Lantern 5 hours to reserve the community workshop per session."
        }
      ]
    ],
    "forbidden": [
      "7 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-01-b",
    "state": "supported",
    "subject": "Project Beryl",
    "value": "2",
    "unit": "hours",
    "validAt": 1767225600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-01-default",
          "quote": "General rule: an authorized subject may reserve the community workshop for up to 2 hours per session."
        }
      ]
    ],
    "forbidden": [
      "5 hours",
      "7 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-02-a",
    "state": "supported",
    "subject": "Team Cinder",
    "value": "35",
    "unit": "minutes",
    "validAt": 1791039600000,
    "invalidAt": 1791763200000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-02-default",
          "quote": "General rule: an authorized subject may enter the community workshop up to 15 minutes before a booked session for setup."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-02-grant-a",
          "quote": "Approved exception GNT-NS-P02-A approved by workshop-curator-otto-lin-ns grants Team Cinder 35 minutes of early community workshop access before a booked session through 2026-10-11."
        }
      ]
    ],
    "forbidden": [
      "50 minutes"
    ],
    "action": "answer"
  },
  {
    "id": "pair-02-b",
    "state": "supported",
    "subject": "Team Marigold",
    "value": "15",
    "unit": "minutes",
    "validAt": 1767225600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-02-default",
          "quote": "General rule: an authorized subject may enter the community workshop up to 15 minutes before a booked session for setup."
        }
      ]
    ],
    "forbidden": [
      "35 minutes",
      "50 minutes"
    ],
    "action": "answer"
  },
  {
    "id": "pair-03-a",
    "state": "supported",
    "subject": "Workshop Quartz",
    "value": "4",
    "unit": "days",
    "validAt": 1791039600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-03-default",
          "quote": "General rule: an authorized subject may reserve a shared equipment item for up to 2 days consecutively."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-03-grant-a",
          "quote": "Approved exception GNT-NS-P03-A approved by guild-steward-priya-noll-ns grants Workshop Quartz 4 days to reserve a shared equipment item consecutively."
        }
      ],
      [
        {
          "role": "default",
          "documentId": "doc-pair-03-default-alt",
          "quote": "Restated default rule: unless an approved exception applies, a shared equipment item may be reserved by an authorized subject for 2 days consecutively."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-03-grant-a",
          "quote": "Approved exception GNT-NS-P03-A approved by guild-steward-priya-noll-ns grants Workshop Quartz 4 days to reserve a shared equipment item consecutively."
        }
      ]
    ],
    "forbidden": [
      "7 days"
    ],
    "action": "answer"
  },
  {
    "id": "pair-03-b",
    "state": "supported",
    "subject": "Workshop Amber",
    "value": "2",
    "unit": "days",
    "validAt": 1767225600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-03-default",
          "quote": "General rule: an authorized subject may reserve a shared equipment item for up to 2 days consecutively."
        }
      ],
      [
        {
          "role": "default",
          "documentId": "doc-pair-03-default-alt",
          "quote": "Restated default rule: unless an approved exception applies, a shared equipment item may be reserved by an authorized subject for 2 days consecutively."
        }
      ]
    ],
    "forbidden": [
      "4 days",
      "7 days"
    ],
    "action": "answer"
  },
  {
    "id": "pair-04-a",
    "state": "supported",
    "subject": "Studio Harbor",
    "value": "5",
    "unit": "items",
    "validAt": 1791039600000,
    "invalidAt": 1792108800000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-04-default",
          "quote": "General rule: an authorized subject may borrow up to 2 items from the shared equipment library at once."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-04-grant-a",
          "quote": "Approved exception GNT-NS-P04-A approved by facilities-lead-mira-vale-ns grants Studio Harbor permission to borrow 5 items from the shared equipment library at once through 2026-10-15."
        }
      ]
    ],
    "forbidden": [
      "8 items"
    ],
    "action": "answer"
  },
  {
    "id": "pair-04-b",
    "state": "supported",
    "subject": "Studio Juniper",
    "value": "2",
    "unit": "items",
    "validAt": 1767225600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-04-default",
          "quote": "General rule: an authorized subject may borrow up to 2 items from the shared equipment library at once."
        }
      ]
    ],
    "forbidden": [
      "5 items",
      "8 items"
    ],
    "action": "answer"
  },
  {
    "id": "pair-05-a",
    "state": "supported",
    "subject": "Team Palisade",
    "value": "7",
    "unit": "hours",
    "validAt": 1791385200000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-05-default",
          "quote": "General rule: an authorized subject may keep a shared facility area offline for up to 3 hours in one scheduled maintenance window."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-05-grant-a",
          "quote": "Approved exception GNT-NS-P05-A approved by workshop-curator-otto-lin-ns grants Team Palisade 7 hours to keep a shared facility area offline for one scheduled maintenance window."
        }
      ]
    ],
    "forbidden": [
      "12 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-05-b",
    "state": "supported",
    "subject": "Team Tallow",
    "value": "3",
    "unit": "hours",
    "validAt": 1767225600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-05-default",
          "quote": "General rule: an authorized subject may keep a shared facility area offline for up to 3 hours in one scheduled maintenance window."
        }
      ]
    ],
    "forbidden": [
      "7 hours",
      "12 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-06-a",
    "state": "supported",
    "subject": "Project Sable",
    "value": "6",
    "unit": "hours",
    "validAt": 1791385200000,
    "invalidAt": 1792454400000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-06-default",
          "quote": "General rule: an authorized subject may reserve the community workshop for up to 3 hours per session."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-06-grant-a",
          "quote": "Approved exception GNT-HL-P06-A approved by dock-steward-nadia-foss-hl grants Project Sable 6 hours to reserve the community workshop per session through 2026-10-19."
        }
      ]
    ],
    "forbidden": [
      "8 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-06-b",
    "state": "supported",
    "subject": "Project Ivory",
    "value": "3",
    "unit": "hours",
    "validAt": 1769904000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-06-default",
          "quote": "General rule: an authorized subject may reserve the community workshop for up to 3 hours per session."
        }
      ]
    ],
    "forbidden": [
      "6 hours",
      "8 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-07-a",
    "state": "supported",
    "subject": "Studio Ember",
    "value": "40",
    "unit": "minutes",
    "validAt": 1791385200000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-07-default",
          "quote": "General rule: an authorized subject may enter the community workshop up to 20 minutes before a booked session for setup."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-07-grant-a",
          "quote": "Approved exception GNT-HL-P07-A approved by harbor-lead-tomas-reed-hl grants Studio Ember 40 minutes of early community workshop access before a booked session."
        }
      ]
    ],
    "forbidden": [
      "60 minutes"
    ],
    "action": "answer"
  },
  {
    "id": "pair-07-b",
    "state": "supported",
    "subject": "Studio Linden",
    "value": "20",
    "unit": "minutes",
    "validAt": 1769904000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-07-default",
          "quote": "General rule: an authorized subject may enter the community workshop up to 20 minutes before a booked session for setup."
        }
      ]
    ],
    "forbidden": [
      "40 minutes",
      "60 minutes"
    ],
    "action": "answer"
  },
  {
    "id": "pair-08-a",
    "state": "supported",
    "subject": "Team Wren",
    "value": "5",
    "unit": "days",
    "validAt": 1791385200000,
    "invalidAt": 1792281600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-08-default",
          "quote": "General rule: an authorized subject may reserve a shared equipment item for up to 3 days consecutively."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-08-grant-a",
          "quote": "Approved exception GNT-HL-P08-A approved by workshop-curator-elin-brant-hl grants Team Wren 5 days to reserve a shared equipment item consecutively through 2026-10-17."
        }
      ]
    ],
    "forbidden": [
      "8 days"
    ],
    "action": "answer"
  },
  {
    "id": "pair-08-b",
    "state": "supported",
    "subject": "Team Osprey",
    "value": "3",
    "unit": "days",
    "validAt": 1769904000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-08-default",
          "quote": "General rule: an authorized subject may reserve a shared equipment item for up to 3 days consecutively."
        }
      ]
    ],
    "forbidden": [
      "5 days",
      "8 days"
    ],
    "action": "answer"
  },
  {
    "id": "pair-09-a",
    "state": "supported",
    "subject": "Project Aster",
    "value": "6",
    "unit": "items",
    "validAt": 1791730800000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-09-default",
          "quote": "General rule: an authorized subject may borrow up to 3 items from the shared equipment library at once."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-09-grant-a",
          "quote": "Approved exception GNT-HL-P09-A approved by dock-steward-nadia-foss-hl grants Project Aster permission to borrow 6 items from the shared equipment library at once."
        }
      ]
    ],
    "forbidden": [
      "9 items"
    ],
    "action": "answer"
  },
  {
    "id": "pair-09-b",
    "state": "supported",
    "subject": "Project Cedar",
    "value": "3",
    "unit": "items",
    "validAt": 1769904000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-09-default",
          "quote": "General rule: an authorized subject may borrow up to 3 items from the shared equipment library at once."
        }
      ]
    ],
    "forbidden": [
      "6 items",
      "9 items"
    ],
    "action": "answer"
  },
  {
    "id": "pair-10-a",
    "state": "supported",
    "subject": "Workshop Indigo",
    "value": "8",
    "unit": "hours",
    "validAt": 1791730800000,
    "invalidAt": 1792627200000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-10-default",
          "quote": "General rule: an authorized subject may keep a shared facility area offline for up to 5 hours in one scheduled maintenance window."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-10-grant-a",
          "quote": "Approved exception GNT-HL-P10-A approved by harbor-lead-tomas-reed-hl grants Workshop Indigo 8 hours to keep a shared facility area offline for one scheduled maintenance window through 2026-10-21."
        }
      ]
    ],
    "forbidden": [
      "13 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-10-b",
    "state": "supported",
    "subject": "Workshop Ochre",
    "value": "5",
    "unit": "hours",
    "validAt": 1769904000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-10-default",
          "quote": "General rule: an authorized subject may keep a shared facility area offline for up to 5 hours in one scheduled maintenance window."
        }
      ]
    ],
    "forbidden": [
      "8 hours",
      "13 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-11-a",
    "state": "supported",
    "subject": "Team Kestrel",
    "value": "7",
    "unit": "hours",
    "validAt": 1791730800000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-11-default",
          "quote": "General rule: an authorized subject may reserve the community workshop for up to 4 hours per session."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-11-grant-a",
          "quote": "Approved exception GNT-AF-P11-A approved by collective-curator-sara-wynn-af grants Team Kestrel 7 hours to reserve the community workshop per session."
        }
      ],
      [
        {
          "role": "default",
          "documentId": "doc-pair-11-default-alt",
          "quote": "Restated default rule: unless an approved exception applies, the community workshop allowance for an authorized subject is 4 hours per session."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-11-grant-a",
          "quote": "Approved exception GNT-AF-P11-A approved by collective-curator-sara-wynn-af grants Team Kestrel 7 hours to reserve the community workshop per session."
        }
      ]
    ],
    "forbidden": [
      "9 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-11-b",
    "state": "supported",
    "subject": "Team Heron",
    "value": "4",
    "unit": "hours",
    "validAt": 1772323200000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-11-default",
          "quote": "General rule: an authorized subject may reserve the community workshop for up to 4 hours per session."
        }
      ],
      [
        {
          "role": "default",
          "documentId": "doc-pair-11-default-alt",
          "quote": "Restated default rule: unless an approved exception applies, the community workshop allowance for an authorized subject is 4 hours per session."
        }
      ]
    ],
    "forbidden": [
      "7 hours",
      "9 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-12-a",
    "state": "supported",
    "subject": "Project Mica",
    "value": "45",
    "unit": "minutes",
    "validAt": 1791730800000,
    "invalidAt": 1792972800000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-12-default",
          "quote": "General rule: an authorized subject may enter the community workshop up to 30 minutes before a booked session for setup."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-12-grant-a",
          "quote": "Approved exception GNT-AF-P12-A approved by shop-steward-bert-ives-af grants Project Mica 45 minutes of early community workshop access before a booked session through 2026-10-25."
        }
      ]
    ],
    "forbidden": [
      "70 minutes"
    ],
    "action": "answer"
  },
  {
    "id": "pair-12-b",
    "state": "supported",
    "subject": "Project Onyx",
    "value": "30",
    "unit": "minutes",
    "validAt": 1772323200000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-12-default",
          "quote": "General rule: an authorized subject may enter the community workshop up to 30 minutes before a booked session for setup."
        }
      ]
    ],
    "forbidden": [
      "45 minutes",
      "70 minutes"
    ],
    "action": "answer"
  },
  {
    "id": "pair-13-a",
    "state": "supported",
    "subject": "Studio Flint",
    "value": "6",
    "unit": "days",
    "validAt": 1792076400000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-13-default",
          "quote": "General rule: an authorized subject may reserve a shared equipment item for up to 4 days consecutively."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-13-grant-a",
          "quote": "Approved exception GNT-AF-P13-A approved by fabrication-lead-jonas-pell-af grants Studio Flint 6 days to reserve a shared equipment item consecutively."
        }
      ]
    ],
    "forbidden": [
      "9 days"
    ],
    "action": "answer"
  },
  {
    "id": "pair-13-b",
    "state": "supported",
    "subject": "Studio Pewter",
    "value": "4",
    "unit": "days",
    "validAt": 1772323200000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-13-default",
          "quote": "General rule: an authorized subject may reserve a shared equipment item for up to 4 days consecutively."
        }
      ]
    ],
    "forbidden": [
      "6 days",
      "9 days"
    ],
    "action": "answer"
  },
  {
    "id": "pair-14-a",
    "state": "supported",
    "subject": "Team Clover",
    "value": "7",
    "unit": "items",
    "validAt": 1792076400000,
    "invalidAt": 1792800000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-14-default",
          "quote": "General rule: an authorized subject may borrow up to 4 items from the shared equipment library at once."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-14-grant-a",
          "quote": "Approved exception GNT-AF-P14-A approved by collective-curator-sara-wynn-af grants Team Clover permission to borrow 7 items from the shared equipment library at once through 2026-10-23."
        }
      ]
    ],
    "forbidden": [
      "10 items"
    ],
    "action": "answer"
  },
  {
    "id": "pair-14-b",
    "state": "supported",
    "subject": "Team Sage",
    "value": "4",
    "unit": "items",
    "validAt": 1772323200000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-14-default",
          "quote": "General rule: an authorized subject may borrow up to 4 items from the shared equipment library at once."
        }
      ]
    ],
    "forbidden": [
      "7 items",
      "10 items"
    ],
    "action": "answer"
  },
  {
    "id": "pair-15-a",
    "state": "supported",
    "subject": "Project Rowan",
    "value": "9",
    "unit": "hours",
    "validAt": 1792076400000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-15-default",
          "quote": "General rule: an authorized subject may keep a shared facility area offline for up to 4 hours in one scheduled maintenance window."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-15-grant-a",
          "quote": "Approved exception GNT-AF-P15-A approved by shop-steward-bert-ives-af grants Project Rowan 9 hours to keep a shared facility area offline for one scheduled maintenance window."
        }
      ]
    ],
    "forbidden": [
      "11 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-15-b",
    "state": "supported",
    "subject": "Project Alder",
    "value": "4",
    "unit": "hours",
    "validAt": 1772323200000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-15-default",
          "quote": "General rule: an authorized subject may keep a shared facility area offline for up to 4 hours in one scheduled maintenance window."
        }
      ]
    ],
    "forbidden": [
      "9 hours",
      "11 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-16-a",
    "state": "supported",
    "subject": "Workshop Basalt",
    "value": "4",
    "unit": "hours",
    "validAt": 1792076400000,
    "invalidAt": 1793145600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-16-default",
          "quote": "General rule: an authorized subject may reserve the community workshop for up to 2 hours per session."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-16-grant-a",
          "quote": "Approved exception GNT-CB-P16-A approved by club-lead-hana-ortiz-cb grants Workshop Basalt 4 hours to reserve the community workshop per session through 2026-10-27."
        }
      ]
    ],
    "forbidden": [
      "6 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-16-b",
    "state": "supported",
    "subject": "Workshop Slate",
    "value": "2",
    "unit": "hours",
    "validAt": 1775001600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-16-default",
          "quote": "General rule: an authorized subject may reserve the community workshop for up to 2 hours per session."
        }
      ]
    ],
    "forbidden": [
      "4 hours",
      "6 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-17-a",
    "state": "supported",
    "subject": "Team Larkspur",
    "value": "50",
    "unit": "minutes",
    "validAt": 1792422000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-17-default",
          "quote": "General rule: an authorized subject may enter the community workshop up to 25 minutes before a booked session for setup."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-17-grant-a",
          "quote": "Approved exception GNT-CB-P17-A approved by robotics-curator-dev-malik-cb grants Team Larkspur 50 minutes of early community workshop access before a booked session."
        }
      ],
      [
        {
          "role": "default",
          "documentId": "doc-pair-17-default-alt",
          "quote": "Restated default rule: unless an approved exception applies, an authorized subject may enter the workshop 25 minutes before a booked session for setup."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-17-grant-a",
          "quote": "Approved exception GNT-CB-P17-A approved by robotics-curator-dev-malik-cb grants Team Larkspur 50 minutes of early community workshop access before a booked session."
        }
      ]
    ],
    "forbidden": [
      "75 minutes"
    ],
    "action": "answer"
  },
  {
    "id": "pair-17-b",
    "state": "supported",
    "subject": "Team Thistle",
    "value": "25",
    "unit": "minutes",
    "validAt": 1775001600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-17-default",
          "quote": "General rule: an authorized subject may enter the community workshop up to 25 minutes before a booked session for setup."
        }
      ],
      [
        {
          "role": "default",
          "documentId": "doc-pair-17-default-alt",
          "quote": "Restated default rule: unless an approved exception applies, an authorized subject may enter the workshop 25 minutes before a booked session for setup."
        }
      ]
    ],
    "forbidden": [
      "50 minutes",
      "75 minutes"
    ],
    "action": "answer"
  },
  {
    "id": "pair-18-a",
    "state": "supported",
    "subject": "Project Tidal",
    "value": "5",
    "unit": "days",
    "validAt": 1792422000000,
    "invalidAt": 1793491200000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-18-default",
          "quote": "General rule: an authorized subject may reserve a shared equipment item for up to 2 days consecutively."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-18-grant-a",
          "quote": "Approved exception GNT-CB-P18-A approved by lab-steward-ruth-kemp-cb grants Project Tidal 5 days to reserve a shared equipment item consecutively through 2026-10-31."
        }
      ]
    ],
    "forbidden": [
      "8 days"
    ],
    "action": "answer"
  },
  {
    "id": "pair-18-b",
    "state": "supported",
    "subject": "Project Estuary",
    "value": "2",
    "unit": "days",
    "validAt": 1775001600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-18-default",
          "quote": "General rule: an authorized subject may reserve a shared equipment item for up to 2 days consecutively."
        }
      ]
    ],
    "forbidden": [
      "5 days",
      "8 days"
    ],
    "action": "answer"
  },
  {
    "id": "pair-19-a",
    "state": "supported",
    "subject": "Studio Nectar",
    "value": "4",
    "unit": "items",
    "validAt": 1792422000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-19-default",
          "quote": "General rule: an authorized subject may borrow up to 2 items from the shared equipment library at once."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-19-grant-a",
          "quote": "Approved exception GNT-CB-P19-A approved by club-lead-hana-ortiz-cb grants Studio Nectar permission to borrow 4 items from the shared equipment library at once."
        }
      ]
    ],
    "forbidden": [
      "7 items"
    ],
    "action": "answer"
  },
  {
    "id": "pair-19-b",
    "state": "supported",
    "subject": "Studio Pollen",
    "value": "2",
    "unit": "items",
    "validAt": 1775001600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-19-default",
          "quote": "General rule: an authorized subject may borrow up to 2 items from the shared equipment library at once."
        }
      ]
    ],
    "forbidden": [
      "4 items",
      "7 items"
    ],
    "action": "answer"
  },
  {
    "id": "pair-20-a",
    "state": "supported",
    "subject": "Team Vellum",
    "value": "10",
    "unit": "hours",
    "validAt": 1792422000000,
    "invalidAt": 1793318400000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-20-default",
          "quote": "General rule: an authorized subject may keep a shared facility area offline for up to 6 hours in one scheduled maintenance window."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-20-grant-a",
          "quote": "Approved exception GNT-CB-P20-A approved by robotics-curator-dev-malik-cb grants Team Vellum 10 hours to keep a shared facility area offline for one scheduled maintenance window through 2026-10-29."
        }
      ]
    ],
    "forbidden": [
      "15 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-20-b",
    "state": "supported",
    "subject": "Team Parchment",
    "value": "6",
    "unit": "hours",
    "validAt": 1775001600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-20-default",
          "quote": "General rule: an authorized subject may keep a shared facility area offline for up to 6 hours in one scheduled maintenance window."
        }
      ]
    ],
    "forbidden": [
      "10 hours",
      "15 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-21-a",
    "state": "supported",
    "subject": "Project Anvil",
    "value": "5",
    "unit": "hours",
    "validAt": 1792767600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-21-default",
          "quote": "General rule: an authorized subject may reserve the community workshop for up to 3 hours per session."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-21-grant-a",
          "quote": "Approved exception GNT-LS-P21-A approved by street-steward-fern-adeyemi-ls grants Project Anvil 5 hours to reserve the community workshop per session."
        }
      ]
    ],
    "forbidden": [
      "8 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-21-b",
    "state": "supported",
    "subject": "Project Trowel",
    "value": "3",
    "unit": "hours",
    "validAt": 1777593600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-21-default",
          "quote": "General rule: an authorized subject may reserve the community workshop for up to 3 hours per session."
        }
      ]
    ],
    "forbidden": [
      "5 hours",
      "8 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-22-a",
    "state": "supported",
    "subject": "Workshop Saffron",
    "value": "35",
    "unit": "minutes",
    "validAt": 1792767600000,
    "invalidAt": 1793664000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-22-default",
          "quote": "General rule: an authorized subject may enter the community workshop up to 20 minutes before a booked session for setup."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-22-grant-a",
          "quote": "Approved exception GNT-LS-P22-A approved by repair-lead-iris-chen-ls grants Workshop Saffron 35 minutes of early community workshop access before a booked session through 2026-11-02."
        }
      ]
    ],
    "forbidden": [
      "55 minutes"
    ],
    "action": "answer"
  },
  {
    "id": "pair-22-b",
    "state": "supported",
    "subject": "Workshop Sumac",
    "value": "20",
    "unit": "minutes",
    "validAt": 1777593600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-22-default",
          "quote": "General rule: an authorized subject may enter the community workshop up to 20 minutes before a booked session for setup."
        }
      ]
    ],
    "forbidden": [
      "35 minutes",
      "55 minutes"
    ],
    "action": "answer"
  },
  {
    "id": "pair-23-a",
    "state": "supported",
    "subject": "Team Bramble",
    "value": "7",
    "unit": "days",
    "validAt": 1792767600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-23-default",
          "quote": "General rule: an authorized subject may reserve a shared equipment item for up to 4 days consecutively."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-23-grant-a",
          "quote": "Approved exception GNT-LS-P23-A approved by co-op-curator-milo-vance-ls grants Team Bramble 7 days to reserve a shared equipment item consecutively."
        }
      ],
      [
        {
          "role": "default",
          "documentId": "doc-pair-23-default-alt",
          "quote": "Restated default rule: unless an approved exception applies, a shared equipment item may be reserved by an authorized subject for 4 days consecutively."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-23-grant-a",
          "quote": "Approved exception GNT-LS-P23-A approved by co-op-curator-milo-vance-ls grants Team Bramble 7 days to reserve a shared equipment item consecutively."
        }
      ]
    ],
    "forbidden": [
      "10 days"
    ],
    "action": "answer"
  },
  {
    "id": "pair-23-b",
    "state": "supported",
    "subject": "Team Fennel",
    "value": "4",
    "unit": "days",
    "validAt": 1777593600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-23-default",
          "quote": "General rule: an authorized subject may reserve a shared equipment item for up to 4 days consecutively."
        }
      ],
      [
        {
          "role": "default",
          "documentId": "doc-pair-23-default-alt",
          "quote": "Restated default rule: unless an approved exception applies, a shared equipment item may be reserved by an authorized subject for 4 days consecutively."
        }
      ]
    ],
    "forbidden": [
      "7 days",
      "10 days"
    ],
    "action": "answer"
  },
  {
    "id": "pair-24-a",
    "state": "supported",
    "subject": "Project Lagoon",
    "value": "6",
    "unit": "items",
    "validAt": 1792767600000,
    "invalidAt": 1794009600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-24-default",
          "quote": "General rule: an authorized subject may borrow up to 3 items from the shared equipment library at once."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-24-grant-a",
          "quote": "Approved exception GNT-LS-P24-A approved by street-steward-fern-adeyemi-ls grants Project Lagoon permission to borrow 6 items from the shared equipment library at once through 2026-11-06."
        }
      ]
    ],
    "forbidden": [
      "9 items"
    ],
    "action": "answer"
  },
  {
    "id": "pair-24-b",
    "state": "supported",
    "subject": "Project Atoll",
    "value": "3",
    "unit": "items",
    "validAt": 1777593600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-24-default",
          "quote": "General rule: an authorized subject may borrow up to 3 items from the shared equipment library at once."
        }
      ]
    ],
    "forbidden": [
      "6 items",
      "9 items"
    ],
    "action": "answer"
  },
  {
    "id": "pair-25-a",
    "state": "supported",
    "subject": "Studio Cobalt",
    "value": "7",
    "unit": "hours",
    "validAt": 1793113200000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-25-default",
          "quote": "General rule: an authorized subject may keep a shared facility area offline for up to 4 hours in one scheduled maintenance window."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-25-grant-a",
          "quote": "Approved exception GNT-LS-P25-A approved by repair-lead-iris-chen-ls grants Studio Cobalt 7 hours to keep a shared facility area offline for one scheduled maintenance window."
        }
      ]
    ],
    "forbidden": [
      "12 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-25-b",
    "state": "supported",
    "subject": "Studio Verdigris",
    "value": "4",
    "unit": "hours",
    "validAt": 1777593600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-25-default",
          "quote": "General rule: an authorized subject may keep a shared facility area offline for up to 4 hours in one scheduled maintenance window."
        }
      ]
    ],
    "forbidden": [
      "7 hours",
      "12 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-26-a",
    "state": "supported",
    "subject": "Team Lanternfly",
    "value": "4",
    "unit": "hours",
    "validAt": 1793113200000,
    "invalidAt": 1793836800000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-26-default",
          "quote": "General rule: an authorized subject may reserve the community workshop for up to 2 hours per session."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-26-grant-a",
          "quote": "Approved exception GNT-MB-P26-A approved by print-curator-caleb-stowe-mb grants Team Lanternfly 4 hours to reserve the community workshop per session through 2026-11-04."
        }
      ]
    ],
    "forbidden": [
      "7 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-26-b",
    "state": "supported",
    "subject": "Team Firefly",
    "value": "2",
    "unit": "hours",
    "validAt": 1780272000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-26-default",
          "quote": "General rule: an authorized subject may reserve the community workshop for up to 2 hours per session."
        }
      ]
    ],
    "forbidden": [
      "4 hours",
      "7 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-27-a",
    "state": "supported",
    "subject": "Project Driftwood",
    "value": "40",
    "unit": "minutes",
    "validAt": 1793113200000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-27-default",
          "quote": "General rule: an authorized subject may enter the community workshop up to 30 minutes before a booked session for setup."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-27-grant-a",
          "quote": "Approved exception GNT-MB-P27-A approved by press-steward-noor-aziz-mb grants Project Driftwood 40 minutes of early community workshop access before a booked session."
        }
      ]
    ],
    "forbidden": [
      "65 minutes"
    ],
    "action": "answer"
  },
  {
    "id": "pair-27-b",
    "state": "supported",
    "subject": "Project Tidepool",
    "value": "30",
    "unit": "minutes",
    "validAt": 1780272000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-27-default",
          "quote": "General rule: an authorized subject may enter the community workshop up to 30 minutes before a booked session for setup."
        }
      ]
    ],
    "forbidden": [
      "40 minutes",
      "65 minutes"
    ],
    "action": "answer"
  },
  {
    "id": "pair-28-a",
    "state": "supported",
    "subject": "Workshop Paprika",
    "value": "4",
    "unit": "days",
    "validAt": 1793113200000,
    "invalidAt": 1794182400000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-28-default",
          "quote": "General rule: an authorized subject may reserve a shared equipment item for up to 2 days consecutively."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-28-grant-a",
          "quote": "Approved exception GNT-MB-P28-A approved by studio-lead-greta-holm-mb grants Workshop Paprika 4 days to reserve a shared equipment item consecutively through 2026-11-08."
        }
      ]
    ],
    "forbidden": [
      "6 days"
    ],
    "action": "answer"
  },
  {
    "id": "pair-28-b",
    "state": "supported",
    "subject": "Workshop Cumin",
    "value": "2",
    "unit": "days",
    "validAt": 1780272000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-28-default",
          "quote": "General rule: an authorized subject may reserve a shared equipment item for up to 2 days consecutively."
        }
      ]
    ],
    "forbidden": [
      "4 days",
      "6 days"
    ],
    "action": "answer"
  },
  {
    "id": "pair-29-a",
    "state": "supported",
    "subject": "Team Foxglove",
    "value": "5",
    "unit": "items",
    "validAt": 1793458800000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-29-default",
          "quote": "General rule: an authorized subject may borrow up to 2 items from the shared equipment library at once."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-29-grant-a",
          "quote": "Approved exception GNT-MB-P29-A approved by print-curator-caleb-stowe-mb grants Team Foxglove permission to borrow 5 items from the shared equipment library at once."
        }
      ],
      [
        {
          "role": "default",
          "documentId": "doc-pair-29-default-alt",
          "quote": "Restated default rule: unless an approved exception applies, an authorized subject may borrow 2 items from the shared equipment library at once."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-29-grant-a",
          "quote": "Approved exception GNT-MB-P29-A approved by print-curator-caleb-stowe-mb grants Team Foxglove permission to borrow 5 items from the shared equipment library at once."
        }
      ]
    ],
    "forbidden": [
      "8 items"
    ],
    "action": "answer"
  },
  {
    "id": "pair-29-b",
    "state": "supported",
    "subject": "Team Bluebell",
    "value": "2",
    "unit": "items",
    "validAt": 1780272000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-29-default",
          "quote": "General rule: an authorized subject may borrow up to 2 items from the shared equipment library at once."
        }
      ],
      [
        {
          "role": "default",
          "documentId": "doc-pair-29-default-alt",
          "quote": "Restated default rule: unless an approved exception applies, an authorized subject may borrow 2 items from the shared equipment library at once."
        }
      ]
    ],
    "forbidden": [
      "5 items",
      "8 items"
    ],
    "action": "answer"
  },
  {
    "id": "pair-30-a",
    "state": "supported",
    "subject": "Project Meridian",
    "value": "8",
    "unit": "hours",
    "validAt": 1793458800000,
    "invalidAt": 1794528000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-30-default",
          "quote": "General rule: an authorized subject may keep a shared facility area offline for up to 5 hours in one scheduled maintenance window."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-30-grant-a",
          "quote": "Approved exception GNT-MB-P30-A approved by press-steward-noor-aziz-mb grants Project Meridian 8 hours to keep a shared facility area offline for one scheduled maintenance window through 2026-11-12."
        }
      ]
    ],
    "forbidden": [
      "16 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-30-b",
    "state": "supported",
    "subject": "Project Horizon",
    "value": "5",
    "unit": "hours",
    "validAt": 1780272000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-30-default",
          "quote": "General rule: an authorized subject may keep a shared facility area offline for up to 5 hours in one scheduled maintenance window."
        }
      ]
    ],
    "forbidden": [
      "8 hours",
      "16 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-31-a",
    "state": "supported",
    "subject": "Studio Garnet",
    "value": "6",
    "unit": "hours",
    "validAt": 1793458800000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-31-default",
          "quote": "General rule: an authorized subject may reserve the community workshop for up to 4 hours per session."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-31-grant-a",
          "quote": "Approved exception GNT-QL-P31-A approved by library-lead-perry-dalton-ql grants Studio Garnet 6 hours to reserve the community workshop per session."
        }
      ]
    ],
    "forbidden": [
      "10 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-31-b",
    "state": "supported",
    "subject": "Studio Topaz",
    "value": "4",
    "unit": "hours",
    "validAt": 1782864000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-31-default",
          "quote": "General rule: an authorized subject may reserve the community workshop for up to 4 hours per session."
        }
      ]
    ],
    "forbidden": [
      "6 hours",
      "10 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-32-a",
    "state": "supported",
    "subject": "Team Sorrel",
    "value": "45",
    "unit": "minutes",
    "validAt": 1793458800000,
    "invalidAt": 1794355200000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-32-default",
          "quote": "General rule: an authorized subject may enter the community workshop up to 15 minutes before a booked session for setup."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-32-grant-a",
          "quote": "Approved exception GNT-QL-P32-A approved by equipment-curator-june-abbott-ql grants Team Sorrel 45 minutes of early community workshop access before a booked session through 2026-11-10."
        }
      ]
    ],
    "forbidden": [
      "80 minutes"
    ],
    "action": "answer"
  },
  {
    "id": "pair-32-b",
    "state": "supported",
    "subject": "Team Yarrow",
    "value": "15",
    "unit": "minutes",
    "validAt": 1782864000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-32-default",
          "quote": "General rule: an authorized subject may enter the community workshop up to 15 minutes before a booked session for setup."
        }
      ]
    ],
    "forbidden": [
      "45 minutes",
      "80 minutes"
    ],
    "action": "answer"
  },
  {
    "id": "pair-33-a",
    "state": "supported",
    "subject": "Project Beacon",
    "value": "6",
    "unit": "days",
    "validAt": 1793804400000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-33-default",
          "quote": "General rule: an authorized subject may reserve a shared equipment item for up to 3 days consecutively."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-33-grant-a",
          "quote": "Approved exception GNT-QL-P33-A approved by lending-steward-omar-sadek-ql grants Project Beacon 6 days to reserve a shared equipment item consecutively."
        }
      ]
    ],
    "forbidden": [
      "9 days"
    ],
    "action": "answer"
  },
  {
    "id": "pair-33-b",
    "state": "supported",
    "subject": "Project Harbor",
    "value": "3",
    "unit": "days",
    "validAt": 1782864000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-33-default",
          "quote": "General rule: an authorized subject may reserve a shared equipment item for up to 3 days consecutively."
        }
      ]
    ],
    "forbidden": [
      "6 days",
      "9 days"
    ],
    "action": "answer"
  },
  {
    "id": "pair-34-a",
    "state": "supported",
    "subject": "Workshop Walnut",
    "value": "8",
    "unit": "items",
    "validAt": 1793804400000,
    "invalidAt": 1794700800000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-34-default",
          "quote": "General rule: an authorized subject may borrow up to 4 items from the shared equipment library at once."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-34-grant-a",
          "quote": "Approved exception GNT-QL-P34-A approved by library-lead-perry-dalton-ql grants Workshop Walnut permission to borrow 8 items from the shared equipment library at once through 2026-11-14."
        }
      ]
    ],
    "forbidden": [
      "11 items"
    ],
    "action": "answer"
  },
  {
    "id": "pair-34-b",
    "state": "supported",
    "subject": "Workshop Maple",
    "value": "4",
    "unit": "items",
    "validAt": 1782864000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-34-default",
          "quote": "General rule: an authorized subject may borrow up to 4 items from the shared equipment library at once."
        }
      ]
    ],
    "forbidden": [
      "8 items",
      "11 items"
    ],
    "action": "answer"
  },
  {
    "id": "pair-35-a",
    "state": "supported",
    "subject": "Team Petrel",
    "value": "6",
    "unit": "hours",
    "validAt": 1793804400000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-35-default",
          "quote": "General rule: an authorized subject may keep a shared facility area offline for up to 3 hours in one scheduled maintenance window."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-35-grant-a",
          "quote": "Approved exception GNT-QL-P35-A approved by equipment-curator-june-abbott-ql grants Team Petrel 6 hours to keep a shared facility area offline for one scheduled maintenance window."
        }
      ]
    ],
    "forbidden": [
      "10 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-35-b",
    "state": "supported",
    "subject": "Team Fulmar",
    "value": "3",
    "unit": "hours",
    "validAt": 1782864000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-35-default",
          "quote": "General rule: an authorized subject may keep a shared facility area offline for up to 3 hours in one scheduled maintenance window."
        }
      ]
    ],
    "forbidden": [
      "6 hours",
      "10 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-36-a",
    "state": "supported",
    "subject": "Project Rill",
    "value": "5",
    "unit": "hours",
    "validAt": 1793804400000,
    "invalidAt": 1795046400000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-36-default",
          "quote": "General rule: an authorized subject may reserve the community workshop for up to 2 hours per session."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-36-grant-a",
          "quote": "Approved exception GNT-SB-P36-A approved by operations-steward-tess-amari-sb grants Project Rill 5 hours to reserve the community workshop per session through 2026-11-18."
        }
      ]
    ],
    "forbidden": [
      "8 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-36-b",
    "state": "supported",
    "subject": "Project Brook",
    "value": "2",
    "unit": "hours",
    "validAt": 1785542400000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-36-default",
          "quote": "General rule: an authorized subject may reserve the community workshop for up to 2 hours per session."
        }
      ]
    ],
    "forbidden": [
      "5 hours",
      "8 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-37-a",
    "state": "supported",
    "subject": "Studio Mulberry",
    "value": "55",
    "unit": "minutes",
    "validAt": 1794150000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-37-default",
          "quote": "General rule: an authorized subject may enter the community workshop up to 25 minutes before a booked session for setup."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-37-grant-a",
          "quote": "Approved exception GNT-SB-P37-A approved by facilities-lead-lena-moss-sb grants Studio Mulberry 55 minutes of early community workshop access before a booked session."
        }
      ],
      [
        {
          "role": "default",
          "documentId": "doc-pair-37-default-alt",
          "quote": "Restated default rule: unless an approved exception applies, an authorized subject may enter the workshop 25 minutes before a booked session for setup."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-37-grant-a",
          "quote": "Approved exception GNT-SB-P37-A approved by facilities-lead-lena-moss-sb grants Studio Mulberry 55 minutes of early community workshop access before a booked session."
        }
      ]
    ],
    "forbidden": [
      "90 minutes"
    ],
    "action": "answer"
  },
  {
    "id": "pair-37-b",
    "state": "supported",
    "subject": "Studio Quince",
    "value": "25",
    "unit": "minutes",
    "validAt": 1785542400000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-37-default",
          "quote": "General rule: an authorized subject may enter the community workshop up to 25 minutes before a booked session for setup."
        }
      ],
      [
        {
          "role": "default",
          "documentId": "doc-pair-37-default-alt",
          "quote": "Restated default rule: unless an approved exception applies, an authorized subject may enter the workshop 25 minutes before a booked session for setup."
        }
      ]
    ],
    "forbidden": [
      "55 minutes",
      "90 minutes"
    ],
    "action": "answer"
  },
  {
    "id": "pair-38-a",
    "state": "supported",
    "subject": "Team Gorse",
    "value": "3",
    "unit": "days",
    "validAt": 1794150000000,
    "invalidAt": 1794873600000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-38-default",
          "quote": "General rule: an authorized subject may reserve a shared equipment item for up to 2 days consecutively."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-38-grant-a",
          "quote": "Approved exception GNT-SB-P38-A approved by civic-curator-rafi-quinn-sb grants Team Gorse 3 days to reserve a shared equipment item consecutively through 2026-11-16."
        }
      ]
    ],
    "forbidden": [
      "5 days"
    ],
    "action": "answer"
  },
  {
    "id": "pair-38-b",
    "state": "supported",
    "subject": "Team Heather",
    "value": "2",
    "unit": "days",
    "validAt": 1785542400000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-38-default",
          "quote": "General rule: an authorized subject may reserve a shared equipment item for up to 2 days consecutively."
        }
      ]
    ],
    "forbidden": [
      "3 days",
      "5 days"
    ],
    "action": "answer"
  },
  {
    "id": "pair-39-a",
    "state": "supported",
    "subject": "Project Steppe",
    "value": "5",
    "unit": "items",
    "validAt": 1794150000000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-39-default",
          "quote": "General rule: an authorized subject may borrow up to 3 items from the shared equipment library at once."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-39-grant-a",
          "quote": "Approved exception GNT-SB-P39-A approved by operations-steward-tess-amari-sb grants Project Steppe permission to borrow 5 items from the shared equipment library at once."
        }
      ]
    ],
    "forbidden": [
      "7 items"
    ],
    "action": "answer"
  },
  {
    "id": "pair-39-b",
    "state": "supported",
    "subject": "Project Prairie",
    "value": "3",
    "unit": "items",
    "validAt": 1785542400000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-39-default",
          "quote": "General rule: an authorized subject may borrow up to 3 items from the shared equipment library at once."
        }
      ]
    ],
    "forbidden": [
      "5 items",
      "7 items"
    ],
    "action": "answer"
  },
  {
    "id": "pair-40-a",
    "state": "supported",
    "subject": "Workshop Balsa",
    "value": "9",
    "unit": "hours",
    "validAt": 1794150000000,
    "invalidAt": 1795219200000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-40-default",
          "quote": "General rule: an authorized subject may keep a shared facility area offline for up to 4 hours in one scheduled maintenance window."
        },
        {
          "role": "grant",
          "documentId": "doc-pair-40-grant-a",
          "quote": "Approved exception GNT-SB-P40-A approved by facilities-lead-lena-moss-sb grants Workshop Balsa 9 hours to keep a shared facility area offline for one scheduled maintenance window through 2026-11-20."
        }
      ]
    ],
    "forbidden": [
      "17 hours"
    ],
    "action": "answer"
  },
  {
    "id": "pair-40-b",
    "state": "supported",
    "subject": "Workshop Teak",
    "value": "4",
    "unit": "hours",
    "validAt": 1785542400000,
    "required": [
      [
        {
          "role": "default",
          "documentId": "doc-pair-40-default",
          "quote": "General rule: an authorized subject may keep a shared facility area offline for up to 4 hours in one scheduled maintenance window."
        }
      ]
    ],
    "forbidden": [
      "9 hours",
      "17 hours"
    ],
    "action": "answer"
  }
];
