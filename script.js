  /* =========================================================================
       MODULE 1: js/supabase.js
       ========================================================================= */
    const SupabaseService = (() => {
      const STORAGE_KEY = 'smart_trash_bin_supabase_cfg_v1';
      const TABLE_NAME = 'smart_trash_bin';
      const POLLING_INTERVAL_MS = 30000;

      let client = null;
      let realtimeChannel = null;
      let pollingTimer = null;
      let connectionState = 'disconnected';
      let onDataUpdateCallback = null;
      let onStatusChangeCallback = null;

      function getSavedConfig() {
        try {
          const raw = localStorage.getItem(STORAGE_KEY);
          if (!raw) return null;
          const parsed = JSON.parse(raw);
          if (parsed && parsed.url && parsed.anonKey) {
            return {
              url: parsed.url.trim().replace(/\/+$/, ''),
              anonKey: parsed.anonKey.trim()
            };
          }
        } catch (err) {
          console.error('Gagal membaca konfigurasi Supabase:', err);
        }
        return null;
      }

      function saveConfig(url, anonKey) {
        const cleanConfig = {
          url: url.trim().replace(/\/+$/, ''),
          anonKey: anonKey.trim()
        };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(cleanConfig));
        return cleanConfig;
      }

      function clearConfig() {
        localStorage.removeItem(STORAGE_KEY);
        disconnect();
      }

      function setStatus(state, detail = '') {
        connectionState = state;
        if (typeof onStatusChangeCallback === 'function') {
          onStatusChangeCallback(state, detail);
        }
      }

      function disconnect() {
        if (realtimeChannel && client) {
          try { client.removeChannel(realtimeChannel); } catch (e) {}
          realtimeChannel = null;
        }
        if (pollingTimer) {
          clearInterval(pollingTimer);
          pollingTimer = null;
        }
        client = null;
        setStatus('disconnected', 'Not Configured');
      }

      function createClientInstance(url, anonKey) {
        if (!window.supabase || !window.supabase.createClient) {
          throw new Error('Library Supabase JS CDN gagal dimuat.');
        }
        return window.supabase.createClient(url, anonKey, {
          auth: { persistSession: false, autoRefreshToken: false }
        });
      }

      async function testConnection(url, anonKey) {
        try {
          if (!url || !url.startsWith('http')) {
            return { ok: false, message: 'Project URL tidak valid. Harus diawali dengan https://' };
          }
          if (!anonKey || anonKey.length < 15) {
            return { ok: false, message: 'API Key tidak valid atau terlalu pendek.' };
          }

          const tempClient = createClientInstance(url.trim().replace(/\/+$/, ''), anonKey.trim());
          const { data, error } = await tempClient
            .from(TABLE_NAME)
            .select('id, created_at, jarak_depan, jarak_sampah, status_penuh')
            .order('created_at', { ascending: false })
            .limit(1);

          if (error) {
            return {
              ok: false,
              message: `Gagal mengakses tabel "${TABLE_NAME}": ${error.message}`
            };
          }

          return {
            ok: true,
            message: `Koneksi berhasil! Tabel "${TABLE_NAME}" terhubung (${data.length > 0 ? 'data tersedia' : 'tabel kosong'}).`
          };
        } catch (err) {
          return { ok: false, message: `Kesalahan koneksi: ${err.message}` };
        }
      }

      async function fetchRecords(limit = 500) {
        if (!client) return [];
        const { data, error } = await client
          .from(TABLE_NAME)
          .select('id, created_at, jarak_depan, jarak_sampah, status_penuh')
          .order('created_at', { ascending: false })
          .limit(limit);

        if (error) {
          setStatus('error', error.message);
          throw error;
        }

        setStatus('connected', 'Connected');
        return Array.isArray(data) ? data : [];
      }

      function setupRealtimeAndPolling() {
        if (!client) return;
        if (realtimeChannel) { client.removeChannel(realtimeChannel); realtimeChannel = null; }
        if (pollingTimer) { clearInterval(pollingTimer); pollingTimer = null; }

        const rtBadge = document.getElementById('bin-realtime-badge');

        try {
          realtimeChannel = client
            .channel('smart-trash-bin-live')
            .on(
              'postgres_changes',
              { event: '*', schema: 'public', table: TABLE_NAME },
              async () => {
                try {
                  const latestData = await fetchRecords();
                  if (typeof onDataUpdateCallback === 'function') {
                    onDataUpdateCallback(latestData, 'realtime');
                  }
                } catch (err) {
                  console.error('Realtime refresh error:', err);
                }
              }
            )
            .subscribe((status) => {
              if (rtBadge) {
                if (status === 'SUBSCRIBED') {
                  rtBadge.className = 'badge badge-green';
                  rtBadge.textContent = 'Realtime Live';
                } else {
                  rtBadge.className = 'badge badge-neutral';
                  rtBadge.textContent = 'Polling 30s';
                }
              }
            });
        } catch (rtErr) {
          console.warn('Realtime fallback ke polling:', rtErr);
        }

        pollingTimer = setInterval(async () => {
          try {
            const latestData = await fetchRecords();
            if (typeof onDataUpdateCallback === 'function') {
              onDataUpdateCallback(latestData, 'polling');
            }
          } catch (err) {
            console.error('Polling error:', err);
          }
        }, POLLING_INTERVAL_MS);
      }

      async function initFromSavedConfig() {
        const cfg = getSavedConfig();
        if (!cfg) {
          disconnect();
          return { connected: false, records: [] };
        }
        try {
          client = createClientInstance(cfg.url, cfg.anonKey);
          const records = await fetchRecords();
          setupRealtimeAndPolling();
          return { connected: true, records };
        } catch (err) {
          setStatus('error', err.message || 'Connection Failed');
          return { connected: false, records: [], error: err };
        }
      }

      return {
        getSavedConfig,
        saveConfig,
        clearConfig,
        testConnection,
        fetchRecords,
        initFromSavedConfig,
        disconnect,
        onDataUpdate: (cb) => { onDataUpdateCallback = cb; },
        onStatusChange: (cb) => { onStatusChangeCallback = cb; }
      };
    })();


    /* =========================================================================
       MODULE 2: js/dashboard.js
       ========================================================================= */
    const DashboardUI = (() => {
      function parseValidDistance(val) {
        if (val === null || val === undefined || val === '') return null;
        const num = Number(val);
        if (Number.isNaN(num) || num === 999 || num < 0) return null;
        return num;
      }

      function formatJakartaTime(isoString, mode = 'full') {
        if (!isoString) return '--';
        const date = new Date(isoString);
        if (Number.isNaN(date.getTime())) return '--';

        if (mode === 'time') {
          return new Intl.DateTimeFormat('id-ID', {
            timeZone: 'Asia/Jakarta',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false
          }).format(date) + ' WIB';
        }

        if (mode === 'date') {
          return new Intl.DateTimeFormat('id-ID', {
            timeZone: 'Asia/Jakarta',
            day: '2-digit',
            month: 'short',
            year: 'numeric'
          }).format(date);
        }

        return new Intl.DateTimeFormat('id-ID', {
          timeZone: 'Asia/Jakarta',
          day: '2-digit',
          month: 'short',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false
        }).format(date) + ' WIB';
      }

      function renderEmptyState() {
        document.getElementById('kpi-status-value').textContent = '--';
        document.getElementById('kpi-status-sub').textContent = 'Menunggu data sensor';
        document.getElementById('kpi-trash-dist-value').textContent = '-- cm';
        document.getElementById('kpi-front-dist-value').textContent = '-- cm';
        document.getElementById('kpi-last-time-value').textContent = '--:--:--';
        document.getElementById('kpi-last-date-sub').textContent = 'Asia/Jakarta';
        document.getElementById('kpi-front-state').textContent = '--';
        document.getElementById('kpi-total-logs').textContent = '0';

        const heroStatus = document.getElementById('hero-status-text');
        heroStatus.textContent = '--';
        heroStatus.classList.remove('is-full');
        document.getElementById('hero-time-text').textContent = '--:--:--';
        document.getElementById('hero-date-sub').textContent = 'Asia/Jakarta (WIB)';

        const binCard = document.getElementById('bin-visual-card');
        binCard.classList.remove('state-available', 'state-full');
        binCard.classList.add('state-unknown');
        document.getElementById('bin-indicator-text').textContent = 'MENUNGGU DATA';
        document.getElementById('bin-main-label').textContent = 'BELUM ADA DATA';
        document.getElementById('bin-main-desc').textContent = 'Belum ada data telemetri yang diterima dari Supabase.';
        document.getElementById('bin-mini-trash').textContent = '-- cm';
        document.getElementById('bin-mini-front').textContent = '-- cm';
      }

      function updateHorizontalThresholdBars(records, latest) {
        const trashDist = parseValidDistance(latest.jarak_sampah);
        const frontDist = parseValidDistance(latest.jarak_depan);

        // Bar 1: Trash Fill Ratio (0cm = 100% used, 40cm = 0% used)
        let trashUsedPct = latest.status_penuh ? 92 : 25;
        if (trashDist !== null) {
          const clamped = Math.min(Math.max(trashDist, 0), 40);
          trashUsedPct = Math.min(Math.max(Math.round(((40 - clamped) / 40) * 100), 12), 95);
        }
        const trashFreePct = 100 - trashUsedPct;
        document.getElementById('bar-trash-used').style.width = `${trashUsedPct}%`;
        document.getElementById('bar-trash-used').textContent = `${trashUsedPct}%`;
        document.getElementById('bar-trash-free').style.width = `${trashFreePct}%`;
        document.getElementById('bar-trash-free').textContent = `${trashFreePct}%`;

        // Bar 2: Front Sensor Proximity
        let frontUsedPct = 15;
        if (frontDist !== null) {
          const clampedF = Math.min(Math.max(frontDist, 0), 100);
          frontUsedPct = Math.min(Math.max(Math.round(((100 - clampedF) / 100) * 100), 12), 92);
        }
        const frontFreePct = 100 - frontUsedPct;
        document.getElementById('bar-front-used').style.width = `${frontUsedPct}%`;
        document.getElementById('bar-front-used').textContent = `${frontUsedPct}%`;
        document.getElementById('bar-front-free').style.width = `${frontFreePct}%`;
        document.getElementById('bar-front-free').textContent = `${frontFreePct}%`;

        // Bar 3: Historical Full vs Available Ratio
        const total = records.length || 1;
        const fullCount = records.filter(r => Boolean(r.status_penuh)).length;
        const fullPct = Math.round((fullCount / total) * 100);
        const availPct = 100 - fullPct;
        document.getElementById('bar-normal-used').style.width = `${Math.max(fullPct, 12)}%`;
        document.getElementById('bar-normal-used').textContent = `${fullPct}%`;
        document.getElementById('bar-normal-free').style.width = `${Math.max(availPct, 12)}%`;
        document.getElementById('bar-normal-free').textContent = `${availPct}%`;
      }

      function renderLatestData(records) {
        if (!records || records.length === 0) {
          renderEmptyState();
          return;
        }

        const latest = records[0];
        const isFull = Boolean(latest.status_penuh);
        const trashDist = parseValidDistance(latest.jarak_sampah);
        const frontDist = parseValidDistance(latest.jarak_depan);
        const objectDetected = frontDist !== null && frontDist <= 20;

        // Right 2x3 Situation Tiles
        const statusTile = document.getElementById('tile-bin-status');
        if (isFull) {
          statusTile.className = 'sit-tile tile-coral';
          document.getElementById('kpi-status-value').textContent = 'PENUH';
          document.getElementById('kpi-status-sub').textContent = 'Segera kosongkan';
        } else {
          statusTile.className = 'sit-tile tile-emerald';
          document.getElementById('kpi-status-value').textContent = 'TIDAK PENUH';
          document.getElementById('kpi-status-sub').textContent = 'Kapasitas tersedia';
        }

        document.getElementById('kpi-trash-dist-value').textContent =
          trashDist !== null ? `${trashDist} cm` : 'N/A';

        document.getElementById('kpi-front-dist-value').textContent =
          frontDist !== null ? `${frontDist} cm` : 'Out of range';

        document.getElementById('kpi-last-time-value').textContent =
          formatJakartaTime(latest.created_at, 'time');
        document.getElementById('kpi-last-date-sub').textContent =
          formatJakartaTime(latest.created_at, 'date');

        document.getElementById('kpi-front-state').textContent =
          objectDetected ? 'Objek Terdeteksi' : 'Tidak Ada Objek';

        document.getElementById('kpi-total-logs').textContent =
          records.length.toLocaleString('id-ID');

        // Center Top Dark Teal Banner
        const heroStatus = document.getElementById('hero-status-text');
        heroStatus.textContent = isFull ? 'PENUH' : 'TIDAK PENUH';
        heroStatus.classList.toggle('is-full', isFull);
        document.getElementById('hero-status-sub').textContent =
          isFull ? 'Perlu segera dikosongkan' : 'Kapasitas masih tersedia';
        document.getElementById('hero-time-text').textContent =
          formatJakartaTime(latest.created_at, 'time');
        document.getElementById('hero-date-sub').textContent =
          formatJakartaTime(latest.created_at, 'date');

        // Center Main Trash Bin Dynamic SVG
        const binCard = document.getElementById('bin-visual-card');
        binCard.classList.remove('state-unknown', 'state-available', 'state-full');

        if (isFull) {
          binCard.classList.add('state-full');
          document.getElementById('bin-indicator-text').textContent = 'KAPASITAS MAKSIMAL';
          document.getElementById('bin-main-label').textContent = 'PENUH';
          document.getElementById('bin-main-desc').textContent = 'Tempat sampah perlu segera dikosongkan';
        } else {
          binCard.classList.add('state-available');
          document.getElementById('bin-indicator-text').textContent = 'NORMAL / SIAP';
          document.getElementById('bin-main-label').textContent = 'TIDAK PENUH';
          document.getElementById('bin-main-desc').textContent = 'Kapasitas masih tersedia';
        }

        document.getElementById('bin-mini-trash').textContent =
          trashDist !== null ? `${trashDist} cm` : 'Out of range';
        document.getElementById('bin-mini-front').textContent =
          frontDist !== null ? `${frontDist} cm` : 'Tidak terdeteksi';

        updateHorizontalThresholdBars(records, latest);
      }

      return {
        parseValidDistance,
        formatJakartaTime,
        renderLatestData,
        renderEmptyState
      };
    })();


    /* =========================================================================
       MODULE 3: js/charts.js
       ========================================================================= */
    const ChartsManager = (() => {
      let currentRange = '24h';
      let cachedRecords = [];
      const chartInstances = {};

      function filterRecordsByTimeframe(records, range) {
        if (!Array.isArray(records) || records.length === 0) return [];
        if (range === 'all') return [...records].reverse();

        const now = Date.now();
        const durations = {
          '1h': 1 * 60 * 60 * 1000,
          '6h': 6 * 60 * 60 * 1000,
          '24h': 24 * 60 * 60 * 1000,
          '7d': 7 * 24 * 60 * 60 * 1000
        };
        const cutoff = now - (durations[range] || durations['24h']);

        const filtered = records.filter(row => {
          const t = new Date(row.created_at).getTime();
          return !Number.isNaN(t) && t >= cutoff;
        });

        return filtered.reverse();
      }

      function formatChartLabel(isoString) {
        const d = new Date(isoString);
        if (Number.isNaN(d.getTime())) return '';
        return new Intl.DateTimeFormat('id-ID', {
          timeZone: 'Asia/Jakarta',
          day: '2-digit',
          month: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false
        }).format(d);
      }

      function updateStatusDonut(records) {
        const total = records.length;
        const fullCount = records.filter(r => Boolean(r.status_penuh)).length;
        const availCount = total - fullCount;
        const frontDetections = records.filter(r => {
          const d = DashboardUI.parseValidDistance(r.jarak_depan);
          return d !== null && d <= 20;
        }).length;

        const availPct = total > 0 ? Math.round((availCount / total) * 100) : 0;
        const fullPct = total > 0 ? Math.round((fullCount / total) * 100) : 0;

        document.getElementById('donut-total-tag').textContent = `${total} log`;
        document.getElementById('legend-available-count').textContent = `${availCount} rekaman (${availPct}%)`;
        document.getElementById('legend-full-count').textContent = `${fullCount} rekaman (${fullPct}%)`;
        document.getElementById('legend-front-count').textContent = `${frontDetections} deteksi`;

        const ctx = document.getElementById('chart-status-donut');
        if (!ctx) return;

        const datasetValues = total > 0 ? [availCount, fullCount] : [1, 0];
        const datasetColors = total > 0 ? ['#27B873', '#EF4444'] : ['#DCE5DF', '#DCE5DF'];

        if (chartInstances['donut']) {
          chartInstances['donut'].data.datasets[0].data = datasetValues;
          chartInstances['donut'].data.datasets[0].backgroundColor = datasetColors;
          chartInstances['donut'].update('none');
          return;
        }

        chartInstances['donut'] = new Chart(ctx, {
          type: 'doughnut',
          data: {
            labels: ['Tidak Penuh', 'Penuh'],
            datasets: [{
              data: datasetValues,
              backgroundColor: datasetColors,
              borderWidth: 2,
              borderColor: '#FFFFFF',
              cutout: '64%'
            }]
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
              legend: { display: false },
              tooltip: {
                backgroundColor: '#0C2D20',
                padding: 8,
                cornerRadius: 6
              }
            }
          }
        });
      }

      function createOrUpdateLineChart(canvasId, labels, dataPoints, labelName, borderColor, fillColor) {
        const ctx = document.getElementById(canvasId);
        if (!ctx) return;

        if (chartInstances[canvasId]) {
          chartInstances[canvasId].data.labels = labels;
          chartInstances[canvasId].data.datasets[0].data = dataPoints;
          chartInstances[canvasId].update('none');
          return;
        }

        chartInstances[canvasId] = new Chart(ctx, {
          type: 'line',
          data: {
            labels,
            datasets: [{
              label: labelName,
              data: dataPoints,
              borderColor: borderColor,
              backgroundColor: fillColor,
              borderWidth: 2.2,
              pointRadius: 2.5,
              pointHoverRadius: 5,
              fill: true,
              tension: 0.35,
              spanGaps: true
            }]
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
              legend: { display: false },
              tooltip: {
                backgroundColor: '#0C2D20',
                padding: 9,
                cornerRadius: 7
              }
            },
            scales: {
              x: {
                grid: { display: false },
                ticks: { maxTicksLimit: 8, color: '#68786E', font: { family: 'Inter', size: 11 } }
              },
              y: {
                beginAtZero: true,
                grid: { color: '#E6EFEA' },
                ticks: {
                  color: '#68786E',
                  font: { family: 'Inter', size: 11 },
                  callback: (val) => `${val} cm`
                }
              }
            }
          }
        });
      }

      function createOrUpdateStatusChart(canvasId, labels, statusPoints) {
        const ctx = document.getElementById(canvasId);
        if (!ctx) return;

        if (chartInstances[canvasId]) {
          chartInstances[canvasId].data.labels = labels;
          chartInstances[canvasId].data.datasets[0].data = statusPoints;
          chartInstances[canvasId].update('none');
          return;
        }

        chartInstances[canvasId] = new Chart(ctx, {
          type: 'line',
          data: {
            labels,
            datasets: [{
              label: 'Status Tempat Sampah',
              data: statusPoints,
              borderColor: '#0C2D20',
              backgroundColor: 'rgba(53, 216, 121, 0.14)',
              borderWidth: 2.2,
              stepped: true,
              fill: true,
              pointRadius: 3,
              pointBackgroundColor: (c) => (c.raw === 1 ? '#EF4444' : '#22C55E'),
              pointBorderColor: (c) => (c.raw === 1 ? '#EF4444' : '#22C55E')
            }]
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
              legend: { display: false },
              tooltip: {
                backgroundColor: '#0C2D20',
                padding: 9,
                cornerRadius: 7,
                callbacks: {
                  label: (ctx) => ctx.raw === 1 ? 'Status: PENUH (1)' : 'Status: TIDAK PENUH (0)'
                }
              }
            },
            scales: {
              x: {
                grid: { display: false },
                ticks: { maxTicksLimit: 10, color: '#68786E', font: { family: 'Inter', size: 11 } }
              },
              y: {
                min: -0.15,
                max: 1.15,
                grid: { color: '#E6EFEA' },
                ticks: {
                  stepSize: 1,
                  color: '#68786E',
                  font: { family: 'Inter', size: 11, weight: '600' },
                  callback: (val) => (val === 1 ? 'PENUH' : val === 0 ? 'TIDAK PENUH' : '')
                }
              }
            }
          }
        });
      }

      function renderAllCharts(records = cachedRecords) {
        cachedRecords = records || [];
        updateStatusDonut(cachedRecords);

        const series = filterRecordsByTimeframe(cachedRecords, currentRange);
        const labels = series.map(r => formatChartLabel(r.created_at));
        const trashData = series.map(r => DashboardUI.parseValidDistance(r.jarak_sampah));
        const frontData = series.map(r => DashboardUI.parseValidDistance(r.jarak_depan));
        const statusData = series.map(r => (r.status_penuh ? 1 : 0));

        createOrUpdateLineChart(
          'chart-trash-distance',
          labels,
          trashData,
          'Jarak Sampah (cm)',
          '#27B873',
          'rgba(53, 216, 121, 0.16)'
        );

        createOrUpdateLineChart(
          'chart-front-distance',
          labels,
          frontData,
          'Jarak Depan (cm)',
          '#0C2D20',
          'rgba(12, 45, 32, 0.12)'
        );
      }

      function setTimeframe(range) {
        currentRange = range;
        document.querySelectorAll('.filter-pill-btn').forEach(btn => {
          btn.classList.toggle('active', btn.dataset.range === range);
        });
        renderAllCharts();
      }

      function initFilterEvents() {
        document.querySelectorAll('.filter-pill-btn').forEach(btn => {
          btn.addEventListener('click', () => setTimeframe(btn.dataset.range));
        });
      }

      return {
        renderAllCharts,
        setTimeframe,
        initFilterEvents
      };
    })();


    /* =========================================================================
       MODULE 4: js/history.js
       ========================================================================= */
    const HistoryManager = (() => {
      const PAGE_SIZE = 12;
      let allRecords = [];
      let filteredRecords = [];
      let currentPage = 1;

      function getJakartaDateYYYYMMDD(isoString) {
        if (!isoString) return '';
        const d = new Date(isoString);
        if (Number.isNaN(d.getTime())) return '';
        return new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Jakarta',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit'
        }).format(d);
      }

      function applyFilters() {
        const statusFilter = document.getElementById('filter-history-status').value;
        const dateFilter = document.getElementById('filter-history-date').value;

        filteredRecords = allRecords.filter(row => {
          if (statusFilter === 'full' && !row.status_penuh) return false;
          if (statusFilter === 'available' && row.status_penuh) return false;
          if (dateFilter && getJakartaDateYYYYMMDD(row.created_at) !== dateFilter) return false;
          return true;
        });

        currentPage = 1;
        renderTable();
      }

      function renderTable() {
        const tbody = document.getElementById('history-table-body');
        const totalBadge = document.getElementById('history-total-badge');
        const pageInfo = document.getElementById('pagination-info');
        const pageLabel = document.getElementById('pagination-page-label');
        const prevBtn = document.getElementById('btn-prev-page');
        const nextBtn = document.getElementById('btn-next-page');

        const total = filteredRecords.length;
        totalBadge.textContent = `${total} Data`;

        if (total === 0) {
          tbody.innerHTML = `
            <tr>
              <td colspan="4" class="table-empty-state">
                Tidak ada data riwayat yang sesuai dengan filter saat ini.
              </td>
            </tr>
          `;
          pageInfo.textContent = 'Menampilkan 0 - 0 dari 0 data';
          pageLabel.textContent = 'Hal 1 / 1';
          prevBtn.disabled = true;
          nextBtn.disabled = true;
          return;
        }

        const totalPages = Math.ceil(total / PAGE_SIZE);
        if (currentPage > totalPages) currentPage = totalPages;
        if (currentPage < 1) currentPage = 1;

        const startIdx = (currentPage - 1) * PAGE_SIZE;
        const endIdx = Math.min(startIdx + PAGE_SIZE, total);
        const pageSlice = filteredRecords.slice(startIdx, endIdx);

        tbody.innerHTML = pageSlice.map(row => {
          const timestampStr = DashboardUI.formatJakartaTime(row.created_at, 'full');
          const frontValid = DashboardUI.parseValidDistance(row.jarak_depan);
          const trashValid = DashboardUI.parseValidDistance(row.jarak_sampah);
          const isFull = Boolean(row.status_penuh);

          const frontDisplay = frontValid !== null
            ? `<strong>${frontValid} cm</strong>`
            : `<span style="color: var(--text-secondary);">Di luar jangkauan (${row.jarak_depan ?? 'null'})</span>`;

          const trashDisplay = trashValid !== null
            ? `<strong>${trashValid} cm</strong>`
            : `<span style="color: var(--text-secondary);">Di luar jangkauan (${row.jarak_sampah ?? 'null'})</span>`;

          const statusBadge = isFull
            ? `<span class="badge badge-red">PENUH</span>`
            : `<span class="badge badge-green">TIDAK PENUH</span>`;

          return `
            <tr>
              <td>${timestampStr}</td>
              <td>${frontDisplay}</td>
              <td>${trashDisplay}</td>
              <td>${statusBadge}</td>
            </tr>
          `;
        }).join('');

        pageInfo.textContent = `Menampilkan ${startIdx + 1} - ${endIdx} dari ${total} data`;
        pageLabel.textContent = `Hal ${currentPage} / ${totalPages}`;
        prevBtn.disabled = currentPage <= 1;
        nextBtn.disabled = currentPage >= totalPages;
      }

      function setRecords(records) {
        allRecords = Array.isArray(records) ? records : [];
        applyFilters();
      }

      function initEvents() {
        document.getElementById('filter-history-status').addEventListener('change', applyFilters);
        document.getElementById('filter-history-date').addEventListener('change', applyFilters);

        document.getElementById('btn-reset-history-filters').addEventListener('click', () => {
          document.getElementById('filter-history-status').value = 'all';
          document.getElementById('filter-history-date').value = '';
          applyFilters();
        });

        document.getElementById('btn-prev-page').addEventListener('click', () => {
          if (currentPage > 1) { currentPage--; renderTable(); }
        });

        document.getElementById('btn-next-page').addEventListener('click', () => {
          const totalPages = Math.ceil(filteredRecords.length / PAGE_SIZE);
          if (currentPage < totalPages) { currentPage++; renderTable(); }
        });
      }

      return { setRecords, initEvents };
    })();


    /* =========================================================================
       MODULE 5: js/settings.js
       ========================================================================= */
    const SettingsManager = (() => {
      function showFeedback(type, message) {
        const box = document.getElementById('settings-feedback-box');
        box.className = `alert-box show ${type}`;
        box.textContent = message;
      }

      function clearFeedback() {
        const box = document.getElementById('settings-feedback-box');
        box.className = 'alert-box';
        box.textContent = '';
      }

      function populateFormFromStorage() {
        const saved = SupabaseService.getSavedConfig();
        document.getElementById('input-supabase-url').value = saved ? saved.url : '';
        document.getElementById('input-supabase-key').value = saved ? saved.anonKey : '';
      }

      function initEvents(onConfigChangedCallback) {
        const form = document.getElementById('supabase-settings-form');
        const urlInput = document.getElementById('input-supabase-url');
        const keyInput = document.getElementById('input-supabase-key');
        const toggleKeyBtn = document.getElementById('btn-toggle-key');
        const testBtn = document.getElementById('btn-test-connection');
        const resetBtn = document.getElementById('btn-reset-config');

        toggleKeyBtn.addEventListener('click', () => {
          const isPassword = keyInput.type === 'password';
          keyInput.type = isPassword ? 'text' : 'password';
          toggleKeyBtn.innerHTML = isPassword ? '<i data-lucide="eye-off"></i>' : '<i data-lucide="eye"></i>';
          if (window.lucide) window.lucide.createIcons();
        });

        testBtn.addEventListener('click', async () => {
          clearFeedback();
          testBtn.disabled = true;
          testBtn.classList.add('loading');
          showFeedback('info', 'Menguji koneksi ke Supabase dan memeriksa tabel smart_trash_bin...');

          const result = await SupabaseService.testConnection(urlInput.value.trim(), keyInput.value.trim());
          testBtn.disabled = false;
          testBtn.classList.remove('loading');

          showFeedback(result.ok ? 'success' : 'error', result.message);
        });

        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          clearFeedback();
          const url = urlInput.value.trim();
          const key = keyInput.value.trim();

          if (!url || !key) {
            showFeedback('error', 'Harap isi Supabase Project URL dan API Key.');
            return;
          }

          const saveBtn = document.getElementById('btn-save-config');
          saveBtn.disabled = true;
          showFeedback('info', 'Memverifikasi dan menyimpan konfigurasi...');

          const testRes = await SupabaseService.testConnection(url, key);
          saveBtn.disabled = false;

          if (!testRes.ok) {
            showFeedback('error', `Gagal menyimpan: ${testRes.message}`);
            return;
          }

          SupabaseService.saveConfig(url, key);
          showFeedback('success', 'Konfigurasi disimpan! Dashboard kini terhubung ke Supabase.');
          if (typeof onConfigChangedCallback === 'function') await onConfigChangedCallback();
        });

        resetBtn.addEventListener('click', async () => {
          SupabaseService.clearConfig();
          populateFormFromStorage();
          showFeedback('info', 'Konfigurasi Supabase telah dihapus dari browser.');
          if (typeof onConfigChangedCallback === 'function') await onConfigChangedCallback();
        });
      }

      return { populateFormFromStorage, initEvents };
    })();


    /* =========================================================================
       MODULE 6: js/app.js
       ========================================================================= */
    const App = (() => {
      function showToast(message, isError = false) {
        const container = document.getElementById('toast-container');
        const toast = document.createElement('div');
        toast.className = `toast ${isError ? 'error' : ''}`;
        toast.textContent = message;
        container.appendChild(toast);

        setTimeout(() => {
          toast.style.opacity = '0';
          toast.style.transition = 'opacity 0.25s ease';
          setTimeout(() => toast.remove(), 260);
        }, 3200);
      }

      function switchView(viewName) {
        document.querySelectorAll('.nav-item').forEach(btn => {
          btn.classList.toggle('active', btn.dataset.view === viewName);
        });
        document.querySelectorAll('.view-section').forEach(section => {
          section.classList.toggle('active', section.id === `view-${viewName}`);
        });
        ChartsManager.renderAllCharts();
      }

      function updateConnectionIndicators(state) {
        const headerDot = document.getElementById('header-status-dot');
        const headerText = document.getElementById('header-status-text');
        const setupBanner = document.getElementById('setup-banner');

        headerDot.className = `status-dot ${state}`;

        if (state === 'connected') {
          headerText.textContent = 'Connected';
          setupBanner.classList.add('hidden');
        } else if (state === 'error') {
          headerText.textContent = 'Error';
          setupBanner.classList.remove('hidden');
        } else {
          headerText.textContent = 'Disconnected';
          setupBanner.classList.remove('hidden');
        }
      }

      function handleAllDataUpdated(records) {
        DashboardUI.renderLatestData(records);
        ChartsManager.renderAllCharts(records);
        HistoryManager.setRecords(records);
      }

      async function bootSupabaseConnection() {
        const result = await SupabaseService.initFromSavedConfig();
        if (result.connected) {
          handleAllDataUpdated(result.records);
        } else {
          DashboardUI.renderEmptyState();
          ChartsManager.renderAllCharts([]);
          HistoryManager.setRecords([]);
        }
      }

      function startLiveClock() {
        const clockEl = document.getElementById('live-clock');
        const updateClock = () => {
          const now = new Date();
          const formatted = new Intl.DateTimeFormat('id-ID', {
            timeZone: 'Asia/Jakarta',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false
          }).format(now);
          clockEl.textContent = `${formatted} WIB`;
        };
        updateClock();
        setInterval(updateClock, 1000);
      }

      async function init() {
        if (window.lucide) window.lucide.createIcons();
        startLiveClock();

        document.querySelectorAll('.nav-item').forEach(btn => {
          btn.addEventListener('click', () => switchView(btn.dataset.view));
        });

        document.getElementById('btn-go-settings').addEventListener('click', () => switchView('settings'));

        const refreshBtn = document.getElementById('btn-refresh');
        refreshBtn.addEventListener('click', async () => {
          const cfg = SupabaseService.getSavedConfig();
          if (!cfg) {
            showToast('Silakan konfigurasi Supabase pada menu Settings terlebih dahulu.', true);
            switchView('settings');
            return;
          }
          refreshBtn.disabled = true;
          refreshBtn.classList.add('loading');
          try {
            const records = await SupabaseService.fetchRecords();
            handleAllDataUpdated(records);
            showToast(`Data diperbarui (${records.length} catatan).`);
          } catch (err) {
            showToast(`Gagal memuat ulang data: ${err.message}`, true);
          } finally {
            refreshBtn.disabled = false;
            refreshBtn.classList.remove('loading');
          }
        });

        SupabaseService.onStatusChange(updateConnectionIndicators);
        SupabaseService.onDataUpdate((records, source) => {
          handleAllDataUpdated(records);
          if (source === 'realtime') showToast('Data sensor baru diterima secara real-time!');
        });

        ChartsManager.initFilterEvents();
        HistoryManager.initEvents();
        SettingsManager.populateFormFromStorage();
        SettingsManager.initEvents(async () => { await bootSupabaseConnection(); });

        await bootSupabaseConnection();
      }

      return { init };
    })();

    document.addEventListener('DOMContentLoaded', () => App.init());