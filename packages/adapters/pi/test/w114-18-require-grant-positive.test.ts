import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  createRecipientGrantRequest,
  generateKeypair,
  type PrincipalKeypair,
} from '@mocaos/cortex-core';

import {
  createCortexExtension,
  type AgentToolResult,
  type CortexPiEventMap,
  type CortexPiExtensionOptions,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  type McpServerEntry,
  type ToolDefinition,
} from '../src/index.ts';

const NOW = 1_800_000_000_000;
const PI_PRINCIPAL = 'pi:w114-agent';
const SENDER = 'pi:w114-grantor';
const HERMES_PY_B64 = 'aW1wb3J0IGhhc2hsaWIKaW1wb3J0IGltcG9ydGxpYgppbXBvcnQganNvbgppbXBvcnQgb3MKaW1wb3J0IHN5cwppbXBvcnQgdGVtcGZpbGUKaW1wb3J0IHVuaXR0ZXN0CmZyb20gcGF0aGxpYiBpbXBvcnQgUGF0aAoKQURBUFRFUlMgPSBvcy5lbnZpcm9uLmdldCgnQ09SVEVYX0FEQVBURVJTX0RJUicsICcnKQppZiBBREFQVEVSUyBhbmQgQURBUFRFUlMgbm90IGluIHN5cy5wYXRoOgogICAgc3lzLnBhdGguaW5zZXJ0KDAsIEFEQVBURVJTKQpwbHVnaW4gPSBpbXBvcnRsaWIuaW1wb3J0X21vZHVsZSgnaGVybWVzJykKY2xpZW50X21vZCA9IGltcG9ydGxpYi5pbXBvcnRfbW9kdWxlKCdoZXJtZXMuY2xpZW50JykKQ29ydGV4RXJyb3IgPSBjbGllbnRfbW9kLkNvcnRleEVycm9yCgpOT1cgPSAxXzgwMF8wMDBfMDAwXzAwMApTQ09QRSA9ICdzY29wZTpwcml2YXRlJwpIRVJNRVNfUFJJTkNJUEFMID0gJ2hlcm1lczp3MTE0LWFnZW50JwpTRU5ERVIgPSAncGk6dzExNC1ncmFudG9yJwpSRUNPUkRfUEFUSCA9ICcvdjEvcmVjb3JkJwpBU1NFUlRfUEFUSCA9ICcvdjEvYXNzZXJ0JwpGT1JHRVRfUEFUSCA9ICcvdjEvZm9yZ2V0JwoKCmRlZiBjYW5vbmljYWwodmFsdWUpOgogICAgcmV0dXJuIGpzb24uZHVtcHModmFsdWUsIHNvcnRfa2V5cz1UcnVlLCBzZXBhcmF0b3JzPSgnLCcsICc6JyksIGVuc3VyZV9hc2NpaT1GYWxzZSkKCgpkZWYgbWFrZV9ncmFudChzY29wZT1TQ09QRSwgc2VuZGVyPVNFTkRFUiwgcmVjaXBpZW50PUhFUk1FU19QUklOQ0lQQUwpOgogICAgaXNzdWVkID0gTk9XCiAgICB0dGwgPSA2MF8wMDAKICAgIGJvZHkgPSB7CiAgICAgICAgJ3NjaGVtYSc6ICdjb3J0ZXgvcmVjaXBpZW50LWdyYW50QDEnLAogICAgICAgICdzY29wZUlkJzogc2NvcGUsCiAgICAgICAgJ3NlbmRlclByaW5jaXBhbElkJzogc2VuZGVyLAogICAgICAgICdyZWNpcGllbnRQcmluY2lwYWxJZCc6IHJlY2lwaWVudCwKICAgICAgICAnaXNzdWVkQXQnOiBpc3N1ZWQsCiAgICAgICAgJ2V4cGlyZXNBdCc6IGlzc3VlZCArIHR0bCwKICAgICAgICAndHRsTXMnOiB0dGwsCiAgICAgICAgJ2FwcHJvdmFsQXV0aG9yaXR5VHJhbnNmZXJyZWQnOiBGYWxzZSwKICAgICAgICAnYXBwcm92YWxBdXRob3JpdHknOiAnc2VuZGVyX3JldGFpbmVkJywKICAgICAgICAncHVycG9zZSc6ICdoYW5kb2ZmX2RlbGl2ZXJ5X29ubHknLAogICAgICAgICdjYW5BcHByb3ZlJzogRmFsc2UsCiAgICB9CiAgICBncmFudCA9IGRpY3QoYm9keSkKICAgIGdyYW50WydncmFudElkJ10gPSAncmdyYW50XycgKyBoYXNobGliLnNoYTI1NihjYW5vbmljYWwoYm9keSkuZW5jb2RlKCd1dGYtOCcpKS5oZXhkaWdlc3QoKVs6MzJdCiAgICByZXR1cm4gZ3JhbnQKCgpjbGFzcyBIZXJtZXNIYXJuZXNzOgogICAgZGVmIF9faW5pdF9fKHNlbGYsIHNpZGVjYXJfZXh0cmE9Tm9uZSwgcHJpbmNpcGFsPUhFUk1FU19QUklOQ0lQQUwpOgogICAgICAgIHNlbGYudG1wID0gdGVtcGZpbGUuVGVtcG9yYXJ5RGlyZWN0b3J5KCkKICAgICAgICBzZWxmLmhvbWUgPSBzZWxmLnRtcC5uYW1lCiAgICAgICAgc2lkZWNhciA9IHsndXJsJzogJ2h0dHA6Ly8xMjcuMC4wLjE6OScsICdzY29wZSc6IFNDT1BFLCAnc3luY190dXJucyc6IEZhbHNlfQogICAgICAgIHNpZGVjYXIudXBkYXRlKHNpZGVjYXJfZXh0cmEgb3Ige30pCiAgICAgICAgUGF0aChzZWxmLmhvbWUsICdjb3J0ZXguanNvbicpLndyaXRlX3RleHQoanNvbi5kdW1wcyhzaWRlY2FyLCBzb3J0X2tleXM9VHJ1ZSksIGVuY29kaW5nPSd1dGYtOCcpCiAgICAgICAgc2VsZi5vcHMgPSBbXQogICAgICAgIHNlbGYucHJvdmlkZXIgPSBwbHVnaW4uQ29ydGV4TWVtb3J5UHJvdmlkZXIoKQogICAgICAgIHNlbGYucHJvdmlkZXIuaW5pdGlhbGl6ZSgKICAgICAgICAgICAgJ3Nlc3MtdzExNC0xOCcsCiAgICAgICAgICAgIGhlcm1lc19ob21lPXNlbGYuaG9tZSwKICAgICAgICAgICAgYWdlbnRfY29udGV4dD0ncHJpbWFyeScsCiAgICAgICAgICAgIGNvbnRpbnVpdHlfcHJpbmNpcGFsPXByaW5jaXBhbCwKICAgICAgICAgICAgY29udGludWl0eV9ub3c9bGFtYmRhOiBOT1csCiAgICAgICAgKQogICAgICAgIHNlbGYuY2xpZW50ID0gc2VsZi5wcm92aWRlci5fYmluZF9jbGllbnQoKQoKICAgICAgICBkZWYgZmFrZV9odHRwKG1ldGhvZCwgcGF0aCwgYm9keSwgdGltZW91dCk6CiAgICAgICAgICAgIHNlbGYub3BzLmFwcGVuZCgobWV0aG9kLCBwYXRoLCBkaWN0KGJvZHkgb3Ige30pKSkKICAgICAgICAgICAgaWYgcGF0aC5lbmRzd2l0aChSRUNPUkRfUEFUSCk6CiAgICAgICAgICAgICAgICByZXR1cm4geydldmlkZW5jZUlkJzogJ2V2X3cxMTRfJyArIHN0cihsZW4oc2VsZi5vcHMpKSwgJ3Njb3BlJzogU0NPUEV9CiAgICAgICAgICAgIGlmIHBhdGguZW5kc3dpdGgoQVNTRVJUX1BBVEgpOgogICAgICAgICAgICAgICAgcmV0dXJuIHsnYmVsaWVmSWQnOiAnYmZfdzExNF8nICsgc3RyKGxlbihzZWxmLm9wcykpLCAnc3RhbmRpbmcnOiAncHJvcG9zZWQnfQogICAgICAgICAgICBpZiBwYXRoLmVuZHN3aXRoKEZPUkdFVF9QQVRIKToKICAgICAgICAgICAgICAgIHJldHVybiB7CiAgICAgICAgICAgICAgICAgICAgJ3RvbWJzdG9uZUlkJzogJ3RzX3cxMTRfJyArIHN0cihsZW4oc2VsZi5vcHMpKSwKICAgICAgICAgICAgICAgICAgICAncmV0cmFjdGVkRXZpZGVuY2VJZHMnOiBbJ2V2X3cxMTRfMSddLAogICAgICAgICAgICAgICAgICAgICdyZXRyYWN0ZWRCZWxpZWZJZHMnOiBbJ2JmX3cxMTRfMSddLAogICAgICAgICAgICAgICAgICAgICdjcnlwdG9TaHJlZGRlZCc6IFRydWUsCiAgICAgICAgICAgICAgICB9CiAgICAgICAgICAgIHJldHVybiB7J3N0YXR1cyc6ICdvaycsICdpdGVtcyc6IFtdfQoKICAgICAgICBzZWxmLmNsaWVudC5faHR0cCA9IGZha2VfaHR0cAoKICAgIGRlZiBjYWxsKHNlbGYsIG5hbWUsIGFyZ3MpOgogICAgICAgIHJldHVybiBqc29uLmxvYWRzKHNlbGYucHJvdmlkZXIuaGFuZGxlX3Rvb2xfY2FsbChuYW1lLCBhcmdzKSkKCiAgICBkZWYgY2xvc2Uoc2VsZik6CiAgICAgICAgc2VsZi50bXAuY2xlYW51cCgpCgoKY2xhc3MgSGVybWVzRGVmYXVsdENvbXBhdGliaWxpdHlUZXN0cyh1bml0dGVzdC5UZXN0Q2FzZSk6CiAgICBkZWYgdGVzdF9kZWZhdWx0X3Vuc2V0X2FuZF9mYWxzZV9hbGxvd191bmdyYW50ZWRfcHJvdmlkZXJfYW5kX2NsaWVudF93cml0ZXMoc2VsZik6CiAgICAgICAgZm9yIGV4dHJhIGluICh7fSwgeydyZXF1aXJlR3JhbnQnOiBGYWxzZX0sIHsncmVxdWlyZV9ncmFudCc6IEZhbHNlfSk6CiAgICAgICAgICAgIGhhcm5lc3MgPSBIZXJtZXNIYXJuZXNzKGV4dHJhKQogICAgICAgICAgICB0cnk6CiAgICAgICAgICAgICAgICBmaXJzdCA9IGhhcm5lc3MuY2FsbCgnY29ydGV4X3JlY29yZCcsIHsnY29udGVudCc6ICdEZWZhdWx0IG5vdGUgJyArIHJlcHIoZXh0cmEpfSkKICAgICAgICAgICAgICAgIHNlbGYuYXNzZXJ0VHJ1ZShmaXJzdC5nZXQoJ3N1Y2Nlc3MnKSwgZmlyc3QpCiAgICAgICAgICAgICAgICBldmlkZW5jZV9pZCA9IGZpcnN0WydldmlkZW5jZV9pZCddCiAgICAgICAgICAgICAgICBzZWNvbmQgPSBoYXJuZXNzLmNhbGwoCiAgICAgICAgICAgICAgICAgICAgJ2NvcnRleF9hc3NlcnQnLAogICAgICAgICAgICAgICAgICAgIHsKICAgICAgICAgICAgICAgICAgICAgICAgJ2NvbnRlbnQnOiAnRGVmYXVsdCBub3RlJywKICAgICAgICAgICAgICAgICAgICAgICAgJ2NsYWltX2tleSc6ICd3MTE0LmRlZmF1bHQnLAogICAgICAgICAgICAgICAgICAgICAgICAnZGVyaXZlZF9mcm9tJzogW2V2aWRlbmNlX2lkXSwKICAgICAgICAgICAgICAgICAgICAgICAgJ3F1b3Rlcyc6IFsnRGVmYXVsdCBub3RlJ10sCiAgICAgICAgICAgICAgICAgICAgfSwKICAgICAgICAgICAgICAgICkKICAgICAgICAgICAgICAgIHNlbGYuYXNzZXJ0VHJ1ZShzZWNvbmQuZ2V0KCdzdWNjZXNzJyksIHNlY29uZCkKICAgICAgICAgICAgICAgIHRoaXJkID0gaGFybmVzcy5jYWxsKCdjb3J0ZXhfZm9yZ2V0JywgeydldmlkZW5jZV9pZCc6IGV2aWRlbmNlX2lkLCAncmVhc29uJzogJ2NsZWFudXAnfSkKICAgICAgICAgICAgICAgIHNlbGYuYXNzZXJ0VHJ1ZSh0aGlyZC5nZXQoJ3N1Y2Nlc3MnKSwgdGhpcmQpCiAgICAgICAgICAgICAgICBzZWxmLmFzc2VydEluKCdldmlkZW5jZUlkJywgaGFybmVzcy5jbGllbnQucmVjb3JkKCdEaXJlY3QgZGVmYXVsdCcsIHNjb3BlPVNDT1BFKSkKICAgICAgICAgICAgICAgIHNlbGYuYXNzZXJ0SW4oCiAgICAgICAgICAgICAgICAgICAgJ2JlbGllZklkJywKICAgICAgICAgICAgICAgICAgICBoYXJuZXNzLmNsaWVudC5hc3NlcnRfYmVsaWVmKAogICAgICAgICAgICAgICAgICAgICAgICAnRGlyZWN0IGRlZmF1bHQgY2xhaW0nLAogICAgICAgICAgICAgICAgICAgICAgICBjbGFpbV9rZXk9J3cxMTQuZGlyZWN0LmRlZmF1bHQnLAogICAgICAgICAgICAgICAgICAgICAgICBkZXJpdmVkX2Zyb209Wydldl9kaXJlY3QnXSwKICAgICAgICAgICAgICAgICAgICAgICAgc2NvcGU9U0NPUEUsCiAgICAgICAgICAgICAgICAgICAgKSwKICAgICAgICAgICAgICAgICkKICAgICAgICAgICAgICAgIHNlbGYuYXNzZXJ0SW4oCiAgICAgICAgICAgICAgICAgICAgJ3RvbWJzdG9uZUlkJywKICAgICAgICAgICAgICAgICAgICBoYXJuZXNzLmNsaWVudC5mb3JnZXQoZXZpZGVuY2VfaWQ9J2V2X2RpcmVjdCcsIHJlYXNvbj0nY2xlYW51cCcsIHNjb3BlPVNDT1BFKSwKICAgICAgICAgICAgICAgICkKICAgICAgICAgICAgICAgIHNlbGYuYXNzZXJ0RXF1YWwoCiAgICAgICAgICAgICAgICAgICAgW29wWzFdIGZvciBvcCBpbiBoYXJuZXNzLm9wc10sCiAgICAgICAgICAgICAgICAgICAgW1JFQ09SRF9QQVRILCBBU1NFUlRfUEFUSCwgRk9SR0VUX1BBVEgsIFJFQ09SRF9QQVRILCBBU1NFUlRfUEFUSCwgRk9SR0VUX1BBVEhdLAogICAgICAgICAgICAgICAgKQogICAgICAgICAgICAgICAgZm9yIG9wIGluIGhhcm5lc3Mub3BzOgogICAgICAgICAgICAgICAgICAgIHNlbGYuYXNzZXJ0Tm90SW4oJ2dyYW50Jywgb3BbMl0pCiAgICAgICAgICAgICAgICBzZWxmLmFzc2VydElzKGdldGF0dHIoaGFybmVzcy5jbGllbnQuY29uZmlnLCAncmVxdWlyZV9ncmFudCcsIE5vbmUpLCBGYWxzZSkKICAgICAgICAgICAgZmluYWxseToKICAgICAgICAgICAgICAgIGhhcm5lc3MuY2xvc2UoKQoKCmNsYXNzIEhlcm1lc1JlcXVpcmVHcmFudFBvc2l0aXZlVGVzdHModW5pdHRlc3QuVGVzdENhc2UpOgogICAgZGVmIHRlc3RfdmFsaWRfZ3JhbnRfc3VjY2VlZHNfZm9yX3Byb3ZpZGVyX3Rvb2xzX3JlY29yZF9hc3NlcnRfZm9yZ2V0KHNlbGYpOgogICAgICAgIGhhcm5lc3MgPSBIZXJtZXNIYXJuZXNzKHsncmVxdWlyZUdyYW50JzogVHJ1ZX0pCiAgICAgICAgdHJ5OgogICAgICAgICAgICBncmFudCA9IG1ha2VfZ3JhbnQoKQogICAgICAgICAgICBiZWZvcmUgPSBsZW4oaGFybmVzcy5vcHMpCiAgICAgICAgICAgIHJlY29yZGVkID0gaGFybmVzcy5jYWxsKCdjb3J0ZXhfcmVjb3JkJywgeydjb250ZW50JzogJ0dyYW50ZWQgZXZpZGVuY2UnLCAnZ3JhbnQnOiBncmFudH0pCiAgICAgICAgICAgIHNlbGYuYXNzZXJ0VHJ1ZShyZWNvcmRlZC5nZXQoJ3N1Y2Nlc3MnKSwgcmVjb3JkZWQpCiAgICAgICAgICAgIGV2aWRlbmNlX2lkID0gcmVjb3JkZWRbJ2V2aWRlbmNlX2lkJ10KICAgICAgICAgICAgc2VsZi5hc3NlcnRUcnVlKGV2aWRlbmNlX2lkLnN0YXJ0c3dpdGgoJ2V2XycpKQogICAgICAgICAgICBhc3NlcnRlZCA9IGhhcm5lc3MuY2FsbCgKICAgICAgICAgICAgICAgICdjb3J0ZXhfYXNzZXJ0JywKICAgICAgICAgICAgICAgIHsKICAgICAgICAgICAgICAgICAgICAnY29udGVudCc6ICdHcmFudGVkIGV2aWRlbmNlJywKICAgICAgICAgICAgICAgICAgICAnY2xhaW1fa2V5JzogJ3cxMTQuZ3JhbnRlZCcsCiAgICAgICAgICAgICAgICAgICAgJ2Rlcml2ZWRfZnJvbSc6IFtldmlkZW5jZV9pZF0sCiAgICAgICAgICAgICAgICAgICAgJ3F1b3Rlcyc6IFsnR3JhbnRlZCBldmlkZW5jZSddLAogICAgICAgICAgICAgICAgICAgICdncmFudCc6IGdyYW50LAogICAgICAgICAgICAgICAgfSwKICAgICAgICAgICAgKQogICAgICAgICAgICBzZWxmLmFzc2VydFRydWUoYXNzZXJ0ZWQuZ2V0KCdzdWNjZXNzJyksIGFzc2VydGVkKQogICAgICAgICAgICBzZWxmLmFzc2VydFRydWUoYXNzZXJ0ZWRbJ2JlbGllZl9pZCddLnN0YXJ0c3dpdGgoJ2JmXycpKQogICAgICAgICAgICBmb3Jnb3R0ZW4gPSBoYXJuZXNzLmNhbGwoCiAgICAgICAgICAgICAgICAnY29ydGV4X2ZvcmdldCcsCiAgICAgICAgICAgICAgICB7J2V2aWRlbmNlX2lkJzogZXZpZGVuY2VfaWQsICdyZWFzb24nOiAnY2xlYW51cCcsICdncmFudCc6IGdyYW50fSwKICAgICAgICAgICAgKQogICAgICAgICAgICBzZWxmLmFzc2VydFRydWUoZm9yZ290dGVuLmdldCgnc3VjY2VzcycpLCBmb3Jnb3R0ZW4pCiAgICAgICAgICAgIHNlbGYuYXNzZXJ0RXF1YWwoCiAgICAgICAgICAgICAgICBbb3BbMV0gZm9yIG9wIGluIGhhcm5lc3Mub3BzW2JlZm9yZTpdXSwKICAgICAgICAgICAgICAgIFtSRUNPUkRfUEFUSCwgQVNTRVJUX1BBVEgsIEZPUkdFVF9QQVRIXSwKICAgICAgICAgICAgKQogICAgICAgICAgICBmb3Igb3AgaW4gaGFybmVzcy5vcHNbYmVmb3JlOl06CiAgICAgICAgICAgICAgICBzZWxmLmFzc2VydE5vdEluKCdncmFudCcsIG9wWzJdKQogICAgICAgICAgICAgICAgc2VsZi5hc3NlcnRFcXVhbChvcFsyXS5nZXQoJ3Njb3BlJyksIFNDT1BFKQogICAgICAgIGZpbmFsbHk6CiAgICAgICAgICAgIGhhcm5lc3MuY2xvc2UoKQoKICAgIGRlZiB0ZXN0X3ZhbGlkX2dyYW50X3N1Y2NlZWRzX2Zvcl9kaXJlY3RfY2xpZW50X3JlY29yZF9hc3NlcnRfYmVsaWVmX2ZvcmdldChzZWxmKToKICAgICAgICBoYXJuZXNzID0gSGVybWVzSGFybmVzcyh7J3JlcXVpcmVHcmFudCc6IFRydWV9KQogICAgICAgIHRyeToKICAgICAgICAgICAgZ3JhbnQgPSBtYWtlX2dyYW50KCkKICAgICAgICAgICAgYmVmb3JlID0gbGVuKGhhcm5lc3Mub3BzKQogICAgICAgICAgICByZWNvcmRlZCA9IGhhcm5lc3MuY2xpZW50LnJlY29yZCgKICAgICAgICAgICAgICAgICdEaXJlY3QgZ3JhbnRlZCBldmlkZW5jZScsCiAgICAgICAgICAgICAgICBzY29wZT1TQ09QRSwKICAgICAgICAgICAgICAgIGdyYW50PWdyYW50LAogICAgICAgICAgICAgICAgcHJpbmNpcGFsPUhFUk1FU19QUklOQ0lQQUwsCiAgICAgICAgICAgICAgICBub3dfbXM9Tk9XLAogICAgICAgICAgICApCiAgICAgICAgICAgIHNlbGYuYXNzZXJ0SW4oJ2V2aWRlbmNlSWQnLCByZWNvcmRlZCkKICAgICAgICAgICAgZXZpZGVuY2VfaWQgPSByZWNvcmRlZFsnZXZpZGVuY2VJZCddCiAgICAgICAgICAgIGFzc2VydGVkID0gaGFybmVzcy5jbGllbnQuYXNzZXJ0X2JlbGllZigKICAgICAgICAgICAgICAgICdEaXJlY3QgZ3JhbnRlZCBjbGFpbScsCiAgICAgICAgICAgICAgICBjbGFpbV9rZXk9J3cxMTQuZGlyZWN0LmdyYW50ZWQnLAogICAgICAgICAgICAgICAgZGVyaXZlZF9mcm9tPVtldmlkZW5jZV9pZF0sCiAgICAgICAgICAgICAgICBxdW90ZXM9WydEaXJlY3QgZ3JhbnRlZCBldmlkZW5jZSddLAogICAgICAgICAgICAgICAgc2NvcGU9U0NPUEUsCiAgICAgICAgICAgICAgICBncmFudD1ncmFudCwKICAgICAgICAgICAgICAgIHByaW5jaXBhbD1IRVJNRVNfUFJJTkNJUEFMLAogICAgICAgICAgICAgICAgbm93X21zPU5PVywKICAgICAgICAgICAgKQogICAgICAgICAgICBzZWxmLmFzc2VydEluKCdiZWxpZWZJZCcsIGFzc2VydGVkKQogICAgICAgICAgICBmb3Jnb3R0ZW4gPSBoYXJuZXNzLmNsaWVudC5mb3JnZXQoCiAgICAgICAgICAgICAgICBldmlkZW5jZV9pZD1ldmlkZW5jZV9pZCwKICAgICAgICAgICAgICAgIHJlYXNvbj0nY2xlYW51cCcsCiAgICAgICAgICAgICAgICBzY29wZT1TQ09QRSwKICAgICAgICAgICAgICAgIGdyYW50PWdyYW50LAogICAgICAgICAgICAgICAgcHJpbmNpcGFsPUhFUk1FU19QUklOQ0lQQUwsCiAgICAgICAgICAgICAgICBub3dfbXM9Tk9XLAogICAgICAgICAgICApCiAgICAgICAgICAgIHNlbGYuYXNzZXJ0SW4oJ3RvbWJzdG9uZUlkJywgZm9yZ290dGVuKQogICAgICAgICAgICBzZWxmLmFzc2VydEVxdWFsKAogICAgICAgICAgICAgICAgW29wWzFdIGZvciBvcCBpbiBoYXJuZXNzLm9wc1tiZWZvcmU6XV0sCiAgICAgICAgICAgICAgICBbUkVDT1JEX1BBVEgsIEFTU0VSVF9QQVRILCBGT1JHRVRfUEFUSF0sCiAgICAgICAgICAgICkKICAgICAgICAgICAgZm9yIG9wIGluIGhhcm5lc3Mub3BzW2JlZm9yZTpdOgogICAgICAgICAgICAgICAgc2VsZi5hc3NlcnROb3RJbignZ3JhbnQnLCBvcFsyXSkKICAgICAgICAgICAgICAgIHNlbGYuYXNzZXJ0RXF1YWwob3BbMl0uZ2V0KCdzY29wZScpLCBTQ09QRSkKICAgICAgICBmaW5hbGx5OgogICAgICAgICAgICBoYXJuZXNzLmNsb3NlKCkKCiAgICBkZWYgdGVzdF9yZXF1aXJlX2dyYW50X2FsaWFzX3NpZGVjYXJfa2V5X2FsbG93c192YWxpZF9ncmFudChzZWxmKToKICAgICAgICBoYXJuZXNzID0gSGVybWVzSGFybmVzcyh7J3JlcXVpcmVfZ3JhbnQnOiBUcnVlfSkKICAgICAgICB0cnk6CiAgICAgICAgICAgIGdyYW50ID0gbWFrZV9ncmFudCgpCiAgICAgICAgICAgIGJlZm9yZSA9IGxlbihoYXJuZXNzLm9wcykKICAgICAgICAgICAgcmVjb3JkZWQgPSBoYXJuZXNzLmNhbGwoJ2NvcnRleF9yZWNvcmQnLCB7J2NvbnRlbnQnOiAnQWxpYXMgZ3JhbnRlZCcsICdncmFudCc6IGdyYW50fSkKICAgICAgICAgICAgc2VsZi5hc3NlcnRUcnVlKHJlY29yZGVkLmdldCgnc3VjY2VzcycpLCByZWNvcmRlZCkKICAgICAgICAgICAgc2VsZi5hc3NlcnRFcXVhbChbb3BbMV0gZm9yIG9wIGluIGhhcm5lc3Mub3BzW2JlZm9yZTpdXSwgW1JFQ09SRF9QQVRIXSkKICAgICAgICAgICAgZGVuaWVkID0gaGFybmVzcy5jYWxsKCdjb3J0ZXhfcmVjb3JkJywgeydjb250ZW50JzogJ0FsaWFzIGRlbmllZCd9KQogICAgICAgICAgICBzZWxmLmFzc2VydEZhbHNlKGRlbmllZC5nZXQoJ3N1Y2Nlc3MnKSwgZGVuaWVkKQogICAgICAgICAgICBzZWxmLmFzc2VydEVxdWFsKGRlbmllZC5nZXQoJ2NvZGUnKSwgJ2luc3VmZmljaWVudF9ncmFudCcsIGRlbmllZCkKICAgICAgICAgICAgc2VsZi5hc3NlcnRFcXVhbChkZW5pZWQuZ2V0KCdyZWFzb24nKSwgJ21pc3NpbmdfZ3JhbnQnLCBkZW5pZWQpCiAgICAgICAgICAgIHNlbGYuYXNzZXJ0RXF1YWwoW29wWzFdIGZvciBvcCBpbiBoYXJuZXNzLm9wc1tiZWZvcmU6XV0sIFtSRUNPUkRfUEFUSF0pCiAgICAgICAgZmluYWxseToKICAgICAgICAgICAgaGFybmVzcy5jbG9zZSgpCgogICAgZGVmIHRlc3RfbWlzc2luZ19ncmFudF9kZW5pZXNfcHJvdmlkZXJfdG9vbHNfYW5kX2NsaWVudF93aXRoX3plcm9faHR0cChzZWxmKToKICAgICAgICBoYXJuZXNzID0gSGVybWVzSGFybmVzcyh7J3JlcXVpcmVHcmFudCc6IFRydWV9KQogICAgICAgIHRyeToKICAgICAgICAgICAgYmVmb3JlID0gbGVuKGhhcm5lc3Mub3BzKQogICAgICAgICAgICBkZW5pZWRfY2FsbHMgPSBbCiAgICAgICAgICAgICAgICAoJ2NvcnRleF9yZWNvcmQnLCB7J2NvbnRlbnQnOiAnRGVuaWVkIHJlY29yZCd9KSwKICAgICAgICAgICAgICAgICgKICAgICAgICAgICAgICAgICAgICAnY29ydGV4X2Fzc2VydCcsCiAgICAgICAgICAgICAgICAgICAgewogICAgICAgICAgICAgICAgICAgICAgICAnY29udGVudCc6ICdEZW5pZWQgY2xhaW0nLAogICAgICAgICAgICAgICAgICAgICAgICAnY2xhaW1fa2V5JzogJ3cxMTQuZGVuaWVkJywKICAgICAgICAgICAgICAgICAgICAgICAgJ2Rlcml2ZWRfZnJvbSc6IFsnZXZfbWlzc2luZyddLAogICAgICAgICAgICAgICAgICAgICAgICAncXVvdGVzJzogWydEZW5pZWQgY2xhaW0nXSwKICAgICAgICAgICAgICAgICAgICB9LAogICAgICAgICAgICAgICAgKSwKICAgICAgICAgICAgICAgICgnY29ydGV4X2ZvcmdldCcsIHsnZXZpZGVuY2VfaWQnOiAnZXZfbWlzc2luZycsICdyZWFzb24nOiAnZGVuaWVkJ30pLAogICAgICAgICAgICBdCiAgICAgICAgICAgIGZvciBuYW1lLCBhcmdzIGluIGRlbmllZF9jYWxsczoKICAgICAgICAgICAgICAgIG91dCA9IGhhcm5lc3MuY2FsbChuYW1lLCBhcmdzKQogICAgICAgICAgICAgICAgc2VsZi5hc3NlcnRGYWxzZShvdXQuZ2V0KCdzdWNjZXNzJyksIG91dCkKICAgICAgICAgICAgICAgIHNlbGYuYXNzZXJ0RXF1YWwob3V0LmdldCgnY29kZScpLCAnaW5zdWZmaWNpZW50X2dyYW50Jywgb3V0KQogICAgICAgICAgICAgICAgc2VsZi5hc3NlcnRFcXVhbChvdXQuZ2V0KCdyZWFzb24nKSwgJ21pc3NpbmdfZ3JhbnQnLCBvdXQpCiAgICAgICAgICAgIGZvciBjYWxsIGluICgKICAgICAgICAgICAgICAgIGxhbWJkYTogaGFybmVzcy5jbGllbnQucmVjb3JkKAogICAgICAgICAgICAgICAgICAgICdEZW5pZWQgZGlyZWN0Jywgc2NvcGU9U0NPUEUsIHByaW5jaXBhbD1IRVJNRVNfUFJJTkNJUEFMLCBub3dfbXM9Tk9XCiAgICAgICAgICAgICAgICApLAogICAgICAgICAgICAgICAgbGFtYmRhOiBoYXJuZXNzLmNsaWVudC5hc3NlcnRfYmVsaWVmKAogICAgICAgICAgICAgICAgICAgICdEZW5pZWQgZGlyZWN0JywKICAgICAgICAgICAgICAgICAgICBjbGFpbV9rZXk9J3cxMTQuZGlyZWN0LmRlbmllZCcsCiAgICAgICAgICAgICAgICAgICAgZGVyaXZlZF9mcm9tPVsnZXZfbWlzc2luZyddLAogICAgICAgICAgICAgICAgICAgIHNjb3BlPVNDT1BFLAogICAgICAgICAgICAgICAgICAgIHByaW5jaXBhbD1IRVJNRVNfUFJJTkNJUEFMLAogICAgICAgICAgICAgICAgICAgIG5vd19tcz1OT1csCiAgICAgICAgICAgICAgICApLAogICAgICAgICAgICAgICAgbGFtYmRhOiBoYXJuZXNzLmNsaWVudC5mb3JnZXQoCiAgICAgICAgICAgICAgICAgICAgZXZpZGVuY2VfaWQ9J2V2X21pc3NpbmcnLAogICAgICAgICAgICAgICAgICAgIHJlYXNvbj0nZGVuaWVkJywKICAgICAgICAgICAgICAgICAgICBzY29wZT1TQ09QRSwKICAgICAgICAgICAgICAgICAgICBwcmluY2lwYWw9SEVSTUVTX1BSSU5DSVBBTCwKICAgICAgICAgICAgICAgICAgICBub3dfbXM9Tk9XLAogICAgICAgICAgICAgICAgKSwKICAgICAgICAgICAgKToKICAgICAgICAgICAgICAgIHdpdGggc2VsZi5hc3NlcnRSYWlzZXMoQ29ydGV4RXJyb3IpIGFzIGNhdWdodDoKICAgICAgICAgICAgICAgICAgICBjYWxsKCkKICAgICAgICAgICAgICAgIHNlbGYuYXNzZXJ0RXF1YWwoZ2V0YXR0cihjYXVnaHQuZXhjZXB0aW9uLCAnY29kZScsIE5vbmUpLCAnaW5zdWZmaWNpZW50X2dyYW50JykKICAgICAgICAgICAgc2VsZi5hc3NlcnRFcXVhbChoYXJuZXNzLm9wc1tiZWZvcmU6XSwgW10pCiAgICAgICAgZmluYWxseToKICAgICAgICAgICAgaGFybmVzcy5jbG9zZSgpCgoKaWYgX19uYW1lX18gPT0gJ19fbWFpbl9fJzoKICAgIHVuaXR0ZXN0Lm1haW4odmVyYm9zaXR5PTIp';

type OptionsWithGrant = CortexPiExtensionOptions & { requireGrant?: boolean };

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

class FakePi implements ExtensionAPI {
  readonly tools = new Map<string, ToolDefinition>();
  readonly mcpServers = new Map<string, McpServerEntry>();
  private readonly handlers = new Map<keyof CortexPiEventMap, Handler[]>();

  on<K extends keyof CortexPiEventMap>(
    event: K,
    handler: (event: CortexPiEventMap[K], ctx: ExtensionContext) => unknown,
  ): () => void {
    const list = this.handlers.get(event) ?? [];
    const entry = handler as Handler;
    list.push(entry);
    this.handlers.set(event, list);
    return () => {
      const current = this.handlers.get(event);
      if (!current) return;
      const index = current.indexOf(entry);
      if (index >= 0) current.splice(index, 1);
    };
  }

  registerTool(definition: ToolDefinition): void {
    this.tools.set(definition.name, definition);
  }

  registerMcpServer(name: string, config: McpServerEntry): void {
    this.mcpServers.set(name, config);
  }

  async emit<K extends keyof CortexPiEventMap>(
    event: K,
    payload: CortexPiEventMap[K],
  ): Promise<unknown> {
    let result: unknown;
    for (const handler of this.handlers.get(event) ?? []) {
      const value = await handler(payload, { cwd: process.cwd() });
      if (value !== undefined) result = value;
    }
    return result;
  }

  async callTool(
    name: string,
    params: Record<string, unknown>,
  ): Promise<AgentToolResult<Record<string, unknown>>> {
    const definition = this.tools.get(name);
    if (!definition) throw new Error('tool ' + name + ' is not registered');
    const result = await definition.execute(
      name + '-call',
      params,
      undefined,
      undefined,
      { cwd: process.cwd() },
    );
    return result as AgentToolResult<Record<string, unknown>>;
  }
}

interface Harness {
  engine: CortexEngine;
  principal: PrincipalKeypair;
  pi: FakePi;
  factory: ExtensionFactory;
  options: OptionsWithGrant;
}

const openEngines: CortexEngine[] = [];

function makeHarness(overrides: Partial<OptionsWithGrant> = {}): Harness {
  const engine =
    overrides.engine ??
    new CortexEngine({ dbPath: ':memory:', now: () => NOW });
  openEngines.push(engine);
  const principal = overrides.principal ?? generateKeypair(PI_PRINCIPAL, 'agent');
  const options: OptionsWithGrant = {
    engine,
    principal,
    logger: () => {},
    sessionTelemetry: false,
    autoCapture: false,
    ...overrides,
  };
  const factory = createCortexExtension(options);
  const pi = new FakePi();
  return { engine, principal, pi, factory, options };
}

async function startSession(harness: Harness): Promise<void> {
  await harness.factory(harness.pi);
  await harness.pi.emit('session_start', { reason: 'startup' });
}

function makeGrant(principalId = PI_PRINCIPAL) {
  return createRecipientGrantRequest({
    scopeId: DEFAULT_PRIVATE_SCOPE_ID,
    senderPrincipalId: SENDER,
    recipientPrincipalId: principalId,
    issuedAt: NOW,
    ttlMs: 60_000,
  });
}

afterEach(() => {
  while (openEngines.length > 0) {
    const engine = openEngines.pop();
    try {
      engine?.close();
    } catch {
      // already closed
    }
  }
});

describe('Wave 114 p114-18 Pi requireGrant positive', () => {
  test('default requireGrant unset and false preserve ungranted record/assert/forget', async () => {
    for (const requireGrant of [undefined, false] as const) {
      const harness = makeHarness(
        requireGrant === undefined ? {} : { requireGrant },
      );
      await startSession(harness);
      const content = 'W114 default record ' + String(requireGrant);
      const recorded = await harness.pi.callTool('cortex_record', {
        content,
        source_class: 'w114_note',
      });
      expect(recorded.isError).not.toBe(true);
      const evidenceId = String(recorded.details.evidenceId);
      expect(evidenceId.startsWith('ev_')).toBe(true);

      const asserted = await harness.pi.callTool('cortex_assert', {
        content,
        claim_key: 'w114.default.' + String(requireGrant),
        derived_from: [evidenceId],
        quotes: [content],
      });
      expect(asserted.isError).not.toBe(true);
      expect(String(asserted.details.beliefId).startsWith('bl_')).toBe(true);

      const forgotten = await harness.pi.callTool('cortex_forget', {
        evidence_id: evidenceId,
        reason: 'cleanup',
      });
      expect(forgotten.isError).not.toBe(true);
      expect(forgotten.details.retractedEvidenceIds as string[]).toContain(
        evidenceId,
      );
    }
  });

  test('requireGrant true with a valid explicit grant succeeds on record/assert/forget', async () => {
    const harness = makeHarness({ requireGrant: true });
    await startSession(harness);

    for (const name of ['cortex_record', 'cortex_assert', 'cortex_forget']) {
      const schema = harness.pi.tools.get(name)?.parameters as {
        properties?: Record<string, unknown>;
        required?: string[];
      };
      expect(schema.properties && 'grant' in schema.properties).toBe(true);
      expect(schema.required ?? []).not.toContain('grant');
    }

    const grant = makeGrant(harness.principal.principalId);
    const content = 'W114 granted record content';
    const beforeEvidence = harness.engine.listEvidence(
      DEFAULT_PRIVATE_SCOPE_ID,
      true,
      true,
    ).length;

    const recorded = await harness.pi.callTool('cortex_record', {
      content,
      source_class: 'w114_note',
      grant,
    });
    expect(recorded.isError).not.toBe(true);
    const evidenceId = String(recorded.details.evidenceId);
    expect(evidenceId.startsWith('ev_')).toBe(true);

    const asserted = await harness.pi.callTool('cortex_assert', {
      content,
      claim_key: 'w114.granted',
      derived_from: [evidenceId],
      quotes: [content],
      grant,
    });
    expect(asserted.isError).not.toBe(true);
    const beliefId = String(asserted.details.beliefId);
    expect(beliefId.startsWith('bl_')).toBe(true);

    const forgotten = await harness.pi.callTool('cortex_forget', {
      evidence_id: evidenceId,
      reason: 'cleanup',
      grant,
    });
    expect(forgotten.isError).not.toBe(true);
    expect(forgotten.details.retractedEvidenceIds as string[]).toContain(
      evidenceId,
    );
    expect(forgotten.details.retractedBeliefIds as string[]).toContain(
      beliefId,
    );

    const evidenceRows = harness.engine.listEvidence(
      DEFAULT_PRIVATE_SCOPE_ID,
      true,
      true,
    );
    expect(evidenceRows.length).toBe(beforeEvidence + 1);
    const row = evidenceRows.find((candidate) => candidate.id === evidenceId);
    expect(row).toBeDefined();
    expect(JSON.stringify(row)).not.toContain(grant.grantId);

    const afterValid = await harness.pi.callTool('cortex_record', {
      content: 'W114 second ungranted write',
      source_class: 'w114_note',
    });
    expect(afterValid.isError).toBe(true);
    expect(afterValid.details.code).toBe('insufficient_grant');
    expect(afterValid.details.reason).toBe('missing_grant');
    expect(
      harness.engine.listEvidence(DEFAULT_PRIVATE_SCOPE_ID, true, true).length,
    ).toBe(beforeEvidence + 1);
  });

  test('requireGrant true missing grant denies all three write tools with zero writes', async () => {
    const harness = makeHarness({ requireGrant: true });
    await startSession(harness);
    const evidenceBefore = harness.engine.listEvidence(
      DEFAULT_PRIVATE_SCOPE_ID,
      true,
      true,
    ).length;
    const beliefsBefore = harness.engine.listBeliefs(
      DEFAULT_PRIVATE_SCOPE_ID,
      true,
    ).length;

    const calls: Array<[string, Record<string, unknown>]> = [
      ['cortex_record', { content: 'W114 denied record' }],
      [
        'cortex_assert',
        {
          content: 'W114 denied claim',
          claim_key: 'w114.denied',
          derived_from: ['ev_missing'],
          quotes: ['W114 denied claim'],
        },
      ],
      ['cortex_forget', { evidence_id: 'ev_missing', reason: 'denied' }],
    ];
    for (const [name, params] of calls) {
      const result = await harness.pi.callTool(name, params);
      expect(result.isError).toBe(true);
      expect(result.details.code).toBe('insufficient_grant');
      expect(result.details.reason).toBe('missing_grant');
    }

    expect(
      harness.engine.listEvidence(DEFAULT_PRIVATE_SCOPE_ID, true, true).length,
    ).toBe(evidenceBefore);
    expect(
      harness.engine.listBeliefs(DEFAULT_PRIVATE_SCOPE_ID, true).length,
    ).toBe(beliefsBefore);
  });

  test('Hermes requireGrant positive and default compatibility run via python unittest', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'w114-hermes-'));
    try {
      const scriptPath = join(
        tempDir,
        'test_w114_hermes_require_grant_positive.py',
      );
      writeFileSync(
        scriptPath,
        Buffer.from(HERMES_PY_B64, 'base64').toString('utf8'),
        'utf8',
      );
      const repoRoot = resolve(import.meta.dir, '../../../..');
      const adaptersDir = join(repoRoot, 'packages', 'adapters');
      const proc = spawnSync(process.env.PYTHON ?? 'python3', [scriptPath, '-v'], {
        cwd: repoRoot,
        env: {
          ...process.env,
          CORTEX_ADAPTERS_DIR: adaptersDir,
          PYTHONDONTWRITEBYTECODE: '1',
        },
        encoding: 'utf8',
      });
      const output = [proc.stdout ?? '', proc.stderr ?? ''].join(String.fromCharCode(10));
      expect(proc.status, output).toBe(0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
