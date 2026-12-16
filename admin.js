window.onerror = function(message, source, lineno, colno, error) {
    alert("브라우저 자바스크립트 오류 발생!\n내용: " + message + "\n위치: " + source + " (줄번호: " + lineno + ")");
    return false;
};

document.addEventListener('DOMContentLoaded', async () => {

    // 지금 실제로 불러와진 admin.js 버전을 헤더에 표시 (캐시 때문에 옛날 버전이 떠 있는 건지
    // 바로 눈으로 확인하려고 - 값은 이 파일을 불러온 <script> 태그의 ?v= 그대로 읽어옴)
    try {
        const scriptEl = document.querySelector('script[src*="admin.js"]');
        const match = scriptEl && scriptEl.src.match(/[?&]v=([^&]+)/);
        const versionEl = document.getElementById('appVersionBadge');
        if (versionEl && match) versionEl.textContent = `v${match[1]}`;
    } catch (e) { /* 버전 표시 실패해도 앱 동작에는 영향 없음 */ }

    // 현장소장용 개별 링크 (admin.html?code=현장ID) - 다른 팀장에게 이 링크만 전달하면
    // 암호 없이 바로 그 현장 상세화면으로 들어가고, 다른 현장 목록/전역 설정은 안 보이게 잠가둠
    const urlParams = new URLSearchParams(window.location.search);
    const scopedProjectCode = urlParams.get('code');
    const isScopedManagerView = !!scopedProjectCode;

    // 0. 관리자 암호 잠금 (간단한 접근 차단용 - 강력한 보안은 아니고, 평문 대신 해시로만 비교)
    const ADMIN_PIN_HASH = '96cae35ce8a9b0244178bf28e4966c2ce1b8385723a96a6b838858cdd6ca0a1e';
    const ADMIN_UNLOCK_KEY = 'adminUnlocked';
    // 열려 있다는 표시는 암호 해시에서 따온 값이라, 암호를 바꾸면 이미 열려 있던 모든 기기가 한 번 잠긴다(예전 값 '1' 도 무효)
    const ADMIN_UNLOCK_VALUE = ADMIN_PIN_HASH.slice(0, 16);

    async function sha256Hex(text) {
        const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
        return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
    }

    window.submitAdminPin = function(event) {
        event.preventDefault();
        const input = document.getElementById('pinLockInput');
        const errorEl = document.getElementById('pinLockError');
        const value = (input.value || '').trim();
        sha256Hex(value).then(hash => {
            if (hash === ADMIN_PIN_HASH) {
                localStorage.setItem(ADMIN_UNLOCK_KEY, ADMIN_UNLOCK_VALUE);
                document.getElementById('pinLockOverlay').style.display = 'none';
                errorEl.style.display = 'none';
                runAdminInit();
            } else {
                errorEl.style.display = 'block';
                input.value = '';
                input.focus();
            }
        });
        return false;
    };

    // 공지설정 영역 접기/펼치기 - 한번 설정하면 자주 안 바뀌는 내용이라 기본은 접어둠
    window.toggleNoticeSection = function() {
        const body = document.getElementById('noticeSectionBody');
        const arrow = document.getElementById('noticeSectionToggleArrow');
        const isOpen = body.style.display !== 'none';
        body.style.display = isOpen ? 'none' : 'flex';
        arrow.textContent = isOpen ? '▶ 펼치기' : '▼ 접기';
    };

    // 중점체크사항 영역 접기/펼치기 (공지설정과 동일한 패턴)
    window.toggleCheckpointSection = function() {
        const body = document.getElementById('checkpointSectionBody');
        const arrow = document.getElementById('checkpointSectionToggleArrow');
        const isOpen = body.style.display !== 'none';
        body.style.display = isOpen ? 'none' : 'flex';
        arrow.textContent = isOpen ? '▶ 펼치기' : '▼ 접기';
    };

    window.lockAdminApp = function() {
        localStorage.removeItem(ADMIN_UNLOCK_KEY);
        localStorage.removeItem('cachedAdminListData');   // 잠그면 기기에 저장해 둔 현장 목록·상세도 지운다
        clearDetailCaches();
        location.reload();
    };

    // 모바일 브라우저가 예전 버전 페이지를 계속 들고 있는 경우가 있어서,
    // 매번 새로운 쿼리스트링을 붙여 강제로 새 페이지처럼 다시 불러오게 함 (bfcache/디스크캐시 우회)
    // 현장목록 캐시도 같이 지워서, 다시 열렸을 때 무조건 서버에서 진짜 최신 데이터를 새로 받아오게 함
    window.forceRefreshApp = function() {
        sessionStorage.removeItem('cachedAdminListData');
        localStorage.removeItem('cachedAdminListData');
        clearDetailCaches(); // 현장 상세 캐시도 같이 비워서, 🔄를 누르면 목록/상세 모두 서버에서 새로 받아오게 함
        // 기존 쿼리스트링(예: 현장소장 링크의 ?code=...)은 그대로 유지한 채 캐시버스팅용 _r만 갱신 -
        // 예전처럼 pathname만으로 새로 만들면 ?code=가 날아가서 현장소장 링크의 범위 제한이 풀려버림
        const params = new URLSearchParams(window.location.search);
        params.set('_r', Date.now());
        window.location.href = window.location.pathname + '?' + params.toString();
    };

    // 1. 설정 및 글로벌 변수
    const n8nBase = "https://primary-production-a6fa.up.railway.app";
    // film-admin-get-v2: 기존 6개 순차조회(약 2.7~3.7초) 대신 6개 테이블을 동시조회(병렬)해서
    // 약 1.5~2초로 줄인 버전. 기존 film-admin-get 웹훅/노드는 그대로 살려뒀고(즉시 롤백용),
    // V1/V2 응답이 완전히 동일한지 꼼꼼히 검증(구조 비교, 신규 현장 생성/작업추가/완료 시나리오,
    // 동시요청 스트레스 테스트, 실제 화면 렌더링)한 뒤에 이 한 줄만 바꿔서 전환함.
    const API_ADMIN_GET_URL = `${n8nBase}/webhook/film-admin-get-v2`;
    // film-admin-get-v3 (2026-11-01): V2가 실제로는 시공품목(모든 칸) -> 5개 표 -> 작업목록을 하나씩 차례로 받아
    // 5~13초 걸렸다. V3는 왕복 2번에 동시에 다 받는다. V3가 실패하면 V2로 다시 받는다 (V2는 롤백용으로 그대로 둠)
    const API_ADMIN_GET_URL_V3 = `${n8nBase}/webhook/film-admin-get-v3`;
    // film-quality-get-v2: Airtable 조회를 동시에 보내도록 바꾼 버전 (2.2~2.4초 -> 약 1.3초).
    // 응답 모양은 기존과 완전히 동일하고, 현장명이 겹치는 현장끼리 서로의 작업을 끌어오던 문제도 같이 해결됨
    const API_DETAIL_URL = `${n8nBase}/webhook/film-quality-get-v2`;
    const API_SAVE_URL = `${n8nBase}/webhook/film-quality-save`;
    const API_PUBLISH_URL = `${n8nBase}/webhook/film-blog-publish`;
    const API_JOURNAL_CREATE_URL = `${n8nBase}/webhook/film-journal-create`;
    const API_JOURNAL_LIST_URL = `${n8nBase}/webhook/film-journal-list`;
    const API_JOURNAL_PHOTO_URL = `${n8nBase}/webhook/film-journal-photo-upload`;
    const API_JOURNAL_PHOTO_DELETE_URL = `${n8nBase}/webhook/film-journal-photo-delete`;
    const API_SAMPLE_PHOTO_URL = `${n8nBase}/webhook/film-sample-photo-upload`;
    const API_SAMPLE_PHOTO_DELETE_URL = `${n8nBase}/webhook/film-sample-photo-delete`;
    const API_RAW_PHOTO_UPLOAD_URL = `${n8nBase}/webhook/raw-photo-upload`; // 원본사진(기사 배정 없이 구역만 골라 바로 업로드) 전용
    const API_RAW_PHOTO_UPDATE_URL = `${n8nBase}/webhook/raw-photo-update`; // 이미 올라간 원본사진에 마킹을 다시 편집해서 덮어쓸 때 전용
    // 기사님용 워커 앱 주소. /w/<레코드ID> 형태.
    // 예전엔 github.io 정적 페이지(index.html?code=...)였는데, 정적 호스팅은 서버에서 og 태그를
    // 못 바꿔서 카톡 미리보기 카드가 어느 현장이든 늘 "현장 품질 관리 시스템"으로만 떴다.
    // 기사님이 링크만 보고는 어느 현장인지 알 수 없어서, 갤러리(/g/)·견적서(/q/)와 같은
    // Netlify 사이트로 옮겨 Edge Function 이 카드 제목에 현장명을 넣게 했다.
    const WORKER_APP_BASE_URL = "https://songil.netlify.app/w";
    // 외부 공유용 사진 갤러리(읽기 전용) 주소. /g/<레코드ID> 형태.
    // 예전엔 github.io 정적 페이지였는데, 정적 호스팅은 서버에서 og 태그를 못 바꿔서
    // 카톡 미리보기 카드가 늘 "사진 갤러리"로만 떴다. 견적서 링크(/q/)와 같은
    // Netlify 사이트로 옮겨 Edge Function 이 카드 제목에 현장명을 넣게 했다.
    const GALLERY_APP_BASE_URL = "https://songil.netlify.app/g";
    // 정산견적(품수 기반 사후 견적) 작성 화면. ?site=<현장 recordId> 로 그 현장의 작업목록을 불러와
    // 품수×품단가 + 자재소모량×자재단가 + 부가항목으로 견적을 내고 /s/<코드> 링크로 발행한다.
    // 관리자 PIN 이 같아서 여기서 열면 바로 들어간다. 보관함 현장에도 버튼이 있다 - 정산은 보관 뒤에 하는 일이 많다.
    const SETTLE_APP_BASE_URL = "https://songil.netlify.app/settle.html";

    // 한 "층" 안에서의 방 이름 순서 (탭/버튼을 이 순서로 정렬할 때 기준으로만 쓰임 - 목록을 제한하지 않음)
    const ROOM_ORDER = ['거실', '주방', '현관', '방1', '방2', '방3', '방4', '방5', '방6', '방7', '기타']; // 거실/주방/현관이 제일 많이 쓰여서 맨 앞으로

    // "2층 거실" 같은 구역 문자열을 {floor, room}으로 분해. 층 표기가 없으면 1층으로 취급해서
    // 기존 데이터(층 구분 없던 시절)와 100% 호환되게 함
    function parseZoneFloor(zoneStr) {
        const str = String(zoneStr || '').trim();
        const m = str.match(/^(\d+)층\s+(.*)$/);
        if (m) return { floor: parseInt(m[1], 10), room: m[2] };
        return { floor: 1, room: str || '기타' };
    }

    // 층+방이름을 하나의 구역 문자열로 합침. 1층은 접두어를 안 붙여서 기존 데이터 형태 그대로 유지
    function composeZone(floor, room) {
        const f = parseInt(floor, 10) || 1;
        return f <= 1 ? room : `${f}층 ${room}`;
    }

    // 구역 문자열 목록을 층(오름차순) → 방 순서 기준으로 정렬. 등록 안 된 층/방 이름이 나와도
    // (예: 3층, 다락방 등) 에러 없이 맨 뒤쪽에 자연스럽게 배치됨 - 코드 수정 없이 새 구역에 대응하기 위함
    function sortZones(zones) {
        return [...zones].sort((a, b) => {
            const pa = parseZoneFloor(a);
            const pb = parseZoneFloor(b);
            if (pa.floor !== pb.floor) return pa.floor - pb.floor;
            const ia = ROOM_ORDER.indexOf(pa.room);
            const ib = ROOM_ORDER.indexOf(pb.room);
            const oa = ia === -1 ? ROOM_ORDER.length : ia;
            const ob = ib === -1 ? ROOM_ORDER.length : ib;
            if (oa !== ob) return oa - ob;
            return pa.room.localeCompare(pb.room);
        });
    }


    // ---------- 뒷정리 ('한번에' 품목) ----------
    // 현장정리·본드붓 세척·짐정리처럼 밑작업/시공으로 안 나뉘는 일. 담당 1명(시공기사 칸)·완료 1번(시공완료 칸)을 쓴다.
    // '매일' 반복이면 시공완료는 켜지 않고, 작업목록.완료일자에 'YYYY-MM-DD 기사' 줄이 쌓인다 → 오늘 줄이 있으면 오늘은 완료.
    // 블로그 후보(밑작업완료+시공완료)에는 밑작업완료가 켜질 일이 없어 저절로 빠지고, 고객 갤러리·정산견적에서도 뺀다.
    const CLEANUP_TAB = '__CLEANUP__'; // 업무배정표에서 🧹 뒷정리 탭을 고른 상태

    function 오늘날짜() {
        const d = new Date();
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    // 품목 설정값 (작업방식·반복·사진필수) - 현장 상세(items/masterItems)에 없으면 품목설정(globalMasterItems)에서
    function 품목설정값(itemName) {
        const d = currentDetailData || {};
        const fromMaster = (d.masterItems || []).find(m => m.품목명 === itemName)
            || (globalMasterItems || []).find(m => m.품목명 === itemName);
        return Object.assign({}, fromMaster || {}, (d.items || {})[itemName] || {});
    }
    function is뒷정리(itemName) { return 품목설정값(itemName).작업방식 === '한번에'; }
    function is매일(itemName) { return 품목설정값(itemName).반복 === '매일'; }

    // 완료일자 칸 → [{ 날짜, 이름 }] 최신순
    function 완료기록(fields) {
        return String((fields && fields.완료일자) || '').split('\n').map(s => s.trim()).filter(Boolean)
            .map(line => {
                const i = line.indexOf(' ');
                return i < 0 ? { 날짜: line, 이름: '' } : { 날짜: line.slice(0, i), 이름: line.slice(i + 1).trim() };
            })
            .sort((a, b) => b.날짜.localeCompare(a.날짜));
    }

    // 뒷정리 완료 여부 - 매일이면 '오늘' 줄이 있는지, 한 번이면 시공완료
    function 뒷정리완료(fields, itemName) {
        if (is매일(itemName)) return 완료기록(fields).some(r => r.날짜 === 오늘날짜());
        return !!(fields && fields.시공완료);
    }

    let activeProjectCode = "";
    let currentDetailData = null; // 상세 현장 데이터 캐시
    let draggedData = null; // HTML5 드래그 중 임시 저장 공간
    let activeZoneTab = null; // 품목 배정 매트릭스에서 현재 선택된 구역 탭
    let zonePendingChanges = new Map(); // 매트릭스에서 저장 버튼을 누르기 전까지 쌓아두는 변경사항: 품목명 -> { active?, 밑작업?, 시공? }
    let activeWorkerName = null; // 배정 보드에서 현재 선택된(활성화된) 기사님 이름, 새로고침에도 유지됨
    let globalProjectList = []; // 현장 목록 전체 캐시 (보관함 보기 토글 시 재요청 없이 필터링)
    const projectProgressCache = new Map(); // recordId -> {done, total} | 'loading' | 'error' (카드별 진행률, 중복 조회 방지용 캐시)
    let showArchivedProjects = false; // false: 활성 현장만 표시, true: 보관된 현장만 표시
    let galleryAllPhotos = []; // 사진 갤러리 모달에 로드된 전체 사진 [{url, 구역, 품목명, type: '시공'|'밑작업'}]
    let galleryActiveZone = '전체'; // 사진 갤러리에서 현재 선택된 구역 탭
    let galleryTypeFilter = { 시공: true, 밑작업: false, 원본: false, 뒷정리: false }; // 시공사진/밑작업 사진/원본사진 체크박스 상태 (기본은 시공사진만)
    let galleryFilteredPhotos = []; // 현재 탭 필터링된 사진 목록 (라이트박스 이전/다음 탐색 기준)
    let galleryLightboxIndex = -1; // 라이트박스에서 현재 보고 있는 사진의 인덱스
    let galleryTouchStartX = null; // 스와이프 제스처 시작 X좌표
    let galleryWasSwipe = false; // 방금 제스처가 스와이프였는지 (탭-닫기와 구분용)
    let galleryActiveRecordId = null; // 현재 갤러리 모달에 열려 있는 현장의 레코드ID (공유 링크 생성용)
    let galleryActiveProjectName = ''; // 같은 현장의 현장명 (공유 링크 미리보기 카드 제목용)
    let rawPhotoTargetProject = null; // 원본사진 캡처 팝업에서 현재 대상 현장 { id, name }
    let rawPhotoSelectedZone = null; // 원본사진 캡처 팝업에서 방금 고른 구역

    // 현장일지 탭 상태
    let dayDrafts = []; // { dayNumber, journalId, published, title, feature, episode, sceneFiles[], cleanupFiles[] }
    let activeDayIndex = 0;
    let taskAssignment = {}; // taskId -> dayNumber
    let taskOrder = {}; // taskId -> 그 일차 안에서의 순서(1부터 시작, 글에 들어가는 순서)
    let eligibleTasksCache = [];

    // UI Elements
    const loadingOverlay = document.getElementById('loadingOverlay');
    const loadingText = document.getElementById('loadingText');
    const toast = document.getElementById('toast');
    const projectGrid = document.getElementById('projectGrid');
    
    // Section UI
    const projectListSection = document.getElementById('projectListSection');
    const projectDetailSection = document.getElementById('projectDetailSection');

    // Modals
    const newProjectModal = document.getElementById('newProjectModal');
    const publishModal = document.getElementById('publishModal');
    const journalTabs = document.getElementById('journalTabs');

    // Detail UI Elements
    const detailProjectTitle = document.getElementById('detailProjectTitle');
    const detailProjectDate = document.getElementById('detailProjectDate');
    const zoneAssignTabs = document.getElementById('zoneAssignTabs');
    const zoneAssignItemList = document.getElementById('zoneAssignItemList');
    const zoneItemCountBadge = document.getElementById('zoneItemCountBadge');
    const boardWorkerList = document.getElementById('boardWorkerList');
    const boardAssignmentList = document.getElementById('boardAssignmentList');
    const workerCountBadge = document.getElementById('workerCountBadge');
    const assignedCountBadge = document.getElementById('assignedCountBadge');
    const publishTaskList = document.getElementById('publishTaskList');

    // 모바일: 실시간 업무 배정표 접이식 토글 (데스크탑에서는 CSS가 무시함)
    const assignmentColumnHeader = document.getElementById('assignmentColumnHeader');
    if (assignmentColumnHeader) {
        assignmentColumnHeader.addEventListener('click', () => {
            assignmentColumnHeader.closest('.assignment-column').classList.toggle('open');
        });
    }

    // 모바일: 품목 배정 | 업무배정표 탭 - 탭을 누르면 같은 자리에서 내용이 바뀐다.
    // 넓은 화면(901px~)은 두 구역이 나란히 보여서 CSS 가 탭을 숨긴다.
    (function setupBoardTabs() {
        const lower = document.getElementById('boardLower');
        const bar = document.getElementById('boardJumpTabs');
        const header = document.querySelector('.admin-header');
        if (!lower || !bar) return;
        // 고정 헤더 바로 밑에 탭이 붙도록 헤더 높이를 CSS 변수로 알려준다 (화면 폭마다 높이가 다르다)
        function syncHeaderHeight() {
            document.documentElement.style.setProperty('--admin-header-h', (header ? header.offsetHeight : 0) + 'px');
        }
        syncHeaderHeight();
        window.addEventListener('resize', syncHeaderHeight);
        const tabs = Array.from(bar.querySelectorAll('.board-jump-tab'));
        function show(name) {
            // 내용이 바뀌면 화면 높이가 변해서 위치가 흔들리므로, 탭이 위에 붙어 있었는지는 바꾸기 전에 확인해 둔다
            const wasStuck = bar.getBoundingClientRect().top <= (header ? header.offsetHeight : 0) + 1;
            lower.dataset.tab = name;
            tabs.forEach((t) => t.classList.toggle('active', t.dataset.target === name));
            syncHeaderHeight();
            // 품목을 길게 내려온 상태(탭이 위에 붙어 있는 상태)에서 바꾸면, 새 내용이 맨 위부터 보이게 탭 자리로 올린다
            const headerH = header ? header.offsetHeight : 0;
            if (wasStuck) {
                window.scrollTo({ top: window.scrollY + lower.getBoundingClientRect().top - headerH, behavior: 'auto' });
            }
        }
        tabs.forEach((t) => t.addEventListener('click', () => show(t.dataset.target)));
        // 품목 수(예: 30개)는 탭 안에 보여준다 - 모바일에서는 원래 제목 옆 숫자 배지를 숨기기 때문
        const countSrc = document.getElementById('zoneItemCountBadge');
        const countDst = document.getElementById('boardTabItemCount');
        if (countSrc && countDst) {
            const sync = () => { const t = (countSrc.textContent || '').trim(); countDst.textContent = t ? '(' + t + ')' : ''; };
            sync();
            new MutationObserver(sync).observe(countSrc, { childList: true, characterData: true, subtree: true });
        }
    })();

    // 2. 유틸리티 기능
    function showLoading(text) {
        loadingText.textContent = text;
        loadingOverlay.style.display = 'flex';
    }

    function hideLoading() {
        loadingOverlay.style.display = 'none';
    }

    // 현장 신호가 약해 응답이 안 올 때 로딩이 무한정 멈춰있지 않도록 타임아웃을 걸어주는 fetch 래퍼
    function fetchWithTimeout(url, options = {}, timeoutMs = 25000) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        return fetch(url, { ...options, signal: controller.signal })
            .catch(err => {
                if (err.name === 'AbortError') {
                    throw new Error('네트워크 응답이 없습니다. 신호가 약한 곳인지 확인 후 다시 시도해 주세요.');
                }
                throw err;
            })
            .finally(() => clearTimeout(timer));
    }

    function showToast(message, type = 'success') {
        toast.textContent = message;
        toast.className = `toast show ${type}`;
        setTimeout(() => { toast.className = 'toast'; }, 3000);
    }

    // 전역 함수 노출
    window.goHome = function() {
        if (isScopedManagerView) return; // 현장소장 링크로 들어온 경우 다른 현장 목록으로 못 나가게 막음
        activeProjectCode = "";
        currentDetailData = null;
        localStorage.removeItem('lastActiveProjectCode');
        showSection('projectListSection');
        loadProjectList();
    };

    window.showSection = function(sectionId) {
        projectListSection.style.display = sectionId === 'projectListSection' ? 'block' : 'none';
        projectDetailSection.style.display = sectionId === 'projectDetailSection' ? 'block' : 'none';
        
        // 헤더 버튼 활성화 제어
        document.getElementById('homeTabBtn').classList.toggle('active', sectionId === 'projectListSection');
    };

    // 3. 모달 제어 함수들 (글로벌 바인딩)
    window.openNewProjectModal = function() {
        newProjectModal.style.display = 'flex';
        document.getElementById('newProjectForm').reset();
        
        // 기본 오늘 날짜 입력
        const today = new Date().toISOString().split('T')[0];
        document.getElementById('newProjectDate').value = today;
        
        // 자주 쓰는 공지 칩 active 상태 초기화 (신규 등록 모달에서만)
        document.querySelectorAll('#noticeQuickTags .notice-tag').forEach(tag => tag.classList.remove('active'));
    };

    window.closeNewProjectModal = function() {
        newProjectModal.style.display = 'none';
    };

    // 자주 쓰는 공지사항 태그 토글 핸들러
    window.toggleNoticeTag = function(element, text, textareaId) {
        const textarea = document.getElementById(textareaId || 'newProjectNotice');
        let currentText = textarea.value.trim();

        // 줄바꿈 기준으로 배열 쪼개기
        let lines = currentText ? currentText.split('\n').map(l => l.trim()).filter(l => l !== "") : [];

        const isActive = element.classList.toggle('active');

        if (isActive) {
            // 활성화 시 추가
            if (!lines.includes(text)) {
                lines.push(text);
            }
        } else {
            // 비활성화 시 제거
            lines = lines.filter(line => line !== text);
        }

        textarea.value = lines.join('\n');
    };


    window.closePublishModal = function() {
        publishModal.style.display = 'none';
    };

    // 중앙 실시간 업무 배정표 영역(boardAssignmentList) 드롭 연동 바인딩
    boardAssignmentList.addEventListener('dragover', (e) => {
        e.preventDefault();
        boardAssignmentList.classList.add('dragover');
    });

    boardAssignmentList.addEventListener('dragleave', () => {
        boardAssignmentList.classList.remove('dragover');
    });

    boardAssignmentList.addEventListener('drop', async (e) => {
        e.preventDefault();
        boardAssignmentList.classList.remove('dragover');
        
        if (draggedData) {
            // 현재 활성화(파랗게 클릭 선택)된 기사가 있는지 체크
            if (activeWorkerName) {
                await assignWorker(draggedData.recordId, activeWorkerName, draggedData.stage);
            } else {
                showToast("왼쪽에서 배정할 기사님을 먼저 선택해 주시거나, 혹은 기사 이름 위로 카드를 직접 드래그해 주세요!", "warning");
            }
        }
    });

    // 3.5. 사진 갤러리 라이트박스 스와이프/키보드 탐색 설정 (한 번만 등록)
    (function setupGalleryLightboxGestures() {
        const el = document.getElementById('galleryLightbox');
        if (!el) return;
        el.addEventListener('touchstart', (e) => {
            galleryTouchStartX = e.touches[0].clientX;
            galleryWasSwipe = false;
        }, { passive: true });
        el.addEventListener('touchend', (e) => {
            if (galleryTouchStartX === null) return;
            const deltaX = e.changedTouches[0].clientX - galleryTouchStartX;
            galleryTouchStartX = null;
            if (Math.abs(deltaX) > 40) {
                galleryWasSwipe = true;
                if (deltaX < 0) galleryLightboxNext(); else galleryLightboxPrev();
            }
        });
        document.addEventListener('keydown', (e) => {
            if (el.style.display !== 'flex') return;
            if (e.key === 'ArrowRight') galleryLightboxNext();
            else if (e.key === 'ArrowLeft') galleryLightboxPrev();
            else if (e.key === 'Escape') closeGalleryLightbox();
        });
    })();

    // 4. 초기화 실행: 현장 리스트 로딩 (마지막으로 보던 현장이 있으면 그 화면으로 바로 복귀)
    function runAdminInit() {
        // 현장소장용 개별 링크로 들어온 경우 - 다른 현장 못 보게 상단 메뉴 숨기고, 그 현장 화면으로 바로 진입
        if (isScopedManagerView) {
            const headerNavEl = document.getElementById('headerNav');
            if (headerNavEl) headerNavEl.style.display = 'none';
        }
        // 일정 앱에서 넘어오는 주인용 딥링크 (admin.html#site=<현장 id>). 현장소장 보기(?code=)에서는 무시한다.
        // 암호 확인이 끝난 뒤에만 이 함수가 불리므로 암호 화면을 건너뛰지 않는다.
        // 일정 앱이 '#site=<현장 id>&quote=<견적코드>' 로도 들어온다 (2026-10-18) — 그 현장에 이어 둔 방문견적서
        // &plan= (2026-11-13) — 일정 앱이 계산한 품목 값·기사 페이·이득 비율 (기사별 일감·배정 경고)
        const hashMatch = !isScopedManagerView && /^#site=(rec[A-Za-z0-9]+)(?:&quote=((?:s:)?[A-Za-z0-9_-]*))?(?:&plan=([A-Za-z0-9_-]*))?$/.exec(location.hash);
        const hashCode = hashMatch ? hashMatch[1] : '';
        if (hashMatch && hashMatch[2] !== undefined) 견적코드저장(hashCode, hashMatch[2]);
        // 📄 정산견적 발행 창의 [현장관리자 앱에 적용] (11/17) — 정산 견적서(s:…)가 오면 이었다고 알린다
        if (hashMatch && /^s:/.test(hashMatch[2] || '')) setTimeout(() => showToast('📄 정산 견적서를 이 현장에 이었습니다'), 800);
        if (hashMatch && hashMatch[3]) 일감계획저장(hashCode, hashMatch[3]);
        if (hashMatch) history.replaceState(null, '', location.pathname + location.search);
        loadProjectList().then(() => {
            const targetCode = scopedProjectCode || hashCode || localStorage.getItem('lastActiveProjectCode');
            if (targetCode) {
                // 앱 재진입 - 저장해둔 화면을 바로 띄우고 최신화는 뒤에서 (로딩창 대기 없음)
                showProjectDetail(targetCode, { useCache: true });
            }
        });
    }

    // 현장소장용 링크는 암호 없이 바로 시작, 그 외엔 암호로 이미 인증된 상태면 바로 시작,
    // 아니면 암호 입력창을 띄우고 성공 시 시작.
    // runAdminInit()을 마이크로태스크로 한 틱 미뤄서, 이 시점 이후에 선언되는 const(예: ADMIN_LIST_CACHE_KEY)들이
    // 먼저 다 초기화되게 함 (안 그러면 "Cannot access ... before initialization" 오류 발생)
    if (isScopedManagerView || localStorage.getItem(ADMIN_UNLOCK_KEY) === ADMIN_UNLOCK_VALUE) {
        Promise.resolve().then(runAdminInit);
    } else {
        document.getElementById('pinLockOverlay').style.display = 'flex';
    }


    // 5. 현장 목록 및 자주쓰는공지 불러오기
    let globalQuickNotices = [];
    let globalMasterItems = [];
    let globalSamplePhotos = {}; // "구분|품목명|텍스트" -> 사진URL (품목설정 모달에서 사용)

    // 현장목록은 이 기기(localStorage)에 저장해 두고, 앱을 열면 저장해 둔 목록을 로딩창 없이 바로 그린 뒤
    // 최신 목록은 뒤에서 조용히 받아 바뀐 게 있을 때만 다시 그린다 (2026-11-01, 전에는 탭을 새로 열 때마다
    // 서버 응답 5~13초를 로딩창으로 기다렸다). 뒤에서 받는 건 앱을 열 때 한 번만 한다.
    // 진짜 최신 데이터가 바로 필요하면 상단 🔄 버튼으로 새로고침
    const ADMIN_LIST_CACHE_KEY = 'cachedAdminListData';
    let listRefreshedThisLoad = false;

    function readListCache() {
        try {
            const parsed = JSON.parse(localStorage.getItem(ADMIN_LIST_CACHE_KEY) || 'null');
            // 현장이 0개로 저장된 건 일시적인 조회 오류였을 수 있어 못 믿고 다시 조회함
            return parsed && (parsed.projects || []).length > 0 ? parsed : null;
        } catch (e) {
            return null;   // 깨져 있으면 없는 셈 치고 새로 조회
        }
    }

    function writeListCache(data) {
        try { localStorage.setItem(ADMIN_LIST_CACHE_KEY, JSON.stringify(data)); } catch (e) { /* 저장공간이 꽉 차면 캐시만 포기 */ }
    }

    // V3 를 먼저 부르고, 안 되면(서버 오류 등) V2 로 한 번 더
    async function fetchAdminList() {
        listRefreshedThisLoad = true;
        const get = (url) => fetchWithTimeout(`${url}?_t=${Date.now()}`, { cache: "no-store" });
        let response;
        try {
            response = await get(API_ADMIN_GET_URL_V3);
            if (!response.ok) throw new Error('HTTP ' + response.status);
        } catch (e) {
            console.warn('현장목록 V3 실패 - V2로 다시 받습니다', e);
            response = await get(API_ADMIN_GET_URL);
        }
        if (!response.ok) throw new Error("서버에서 목록 로드 실패");
        let data = await response.json();
        if (Array.isArray(data)) data = data[0] || {};
        return data;
    }

    // 화면에 그려지는 것만 비교 (사진 주소는 받을 때마다 바뀌므로 뺀다)
    function listSignature(d) {
        return JSON.stringify([d.projects, d.progress, d.quickNotices, d.checkpointQuickList, d.masterItems]);
    }

    async function refreshProjectListQuietly(cached) {
        try {
            const data = await fetchAdminList();
            if (!(data.projects || []).length) return;   // 빈 응답은 못 믿음 - 저장해 둔 화면 그대로
            writeListCache(data);
            if (listSignature(data) !== listSignature(cached)) {
                applyProjectListData(data, true);
            } else {
                globalSamplePhotos = data.samplePhotos || {};   // 사진 주소만 새것으로
            }
        } catch (e) {
            console.warn('현장 목록 최신화 실패 - 저장해 둔 목록을 보여줍니다', e);
        }
    }

    // forceRefresh: true면 캐시 무시하고 무조건 서버에서 새로 조회 (데이터가 실제로 바뀐 직후에만 사용)
    async function loadProjectList(forceRefresh = false) {
        if (!forceRefresh) {
            const cached = readListCache();
            if (cached) {
                applyProjectListData(cached, false);
                if (!listRefreshedThisLoad) refreshProjectListQuietly(cached);   // 기다리지 않는다
                return;
            }
        }

        showLoading("현장 목록을 조회하는 중...");
        try {
            const data = await fetchAdminList();
            writeListCache(data);
            applyProjectListData(data, true);
        } catch (error) {
            console.error(error);
            showToast("현장 목록을 불러오지 못했습니다.", "danger");
        } finally {
            hideLoading();
        }
    }

    // isFresh: 방금 서버에서 받아온 진짜 최신 데이터인지 여부.
    // 캐시로 복원하는 경우엔 이미 화면에서 실시간으로 갱신된 진행률(projectProgressCache)을
    // 오래된 캐시값으로 덮어쓰지 않도록, 아직 값이 없는 항목만 채워넣음
    function applyProjectListData(data, isFresh) {
        globalProjectList = data.projects || [];

        Object.entries(data.progress || {}).forEach(([id, val]) => {
            if (isFresh || !projectProgressCache.has(id)) projectProgressCache.set(id, val);
        });

        renderProjectGrid();
        renderNoticeQuickTags(data.quickNotices);
        if (!noticePartsLoaded) loadNoticeParts();
        renderCheckpointQuickTags(data.checkpointQuickList);
        globalMasterItems = data.masterItems || [];
        globalSamplePhotos = data.samplePhotos || {};
    }

    // 서버 재조회 없이 로컬 상태만 바꾼 경우(예: 보관 처리) 캐시도 같이 최신화해서,
    // 다음에 캐시로 복원할 때 방금 바뀐 내용이 다시 원래대로 안 보이게 함
    function refreshListCacheFromMemory() {
        const progress = {};
        projectProgressCache.forEach((val, id) => {
            if (val && val !== 'error') progress[id] = val;
        });
        writeListCache({
            projects: globalProjectList,
            progress,
            quickNotices: globalQuickNotices,
            checkpointQuickList: globalCheckpointQuickList,
            masterItems: globalMasterItems,
            samplePhotos: globalSamplePhotos
        });
    }

    // 자주쓰는공지 칩 동적 렌더링 (신규 현장 등록 모달 + 기존 현장 상세 화면, 두 군데 모두에 반영)
    function renderNoticeQuickTags(notices) {
        globalQuickNotices = notices || globalQuickNotices || [];
        renderQuickTagsInto('noticeQuickTags', 'newProjectNotice');
        renderQuickTagsInto('detailNoticeQuickTags', 'detailProjectNotice');
        renderNoticePartSelects();
    }

    // ===== 공지 템플릿 파트(분류) (2026-10-14) =====
    // 템플릿이 30개를 넘어 한눈에 안 들어와서 '시공/밑작업관련 · 현장일정 · 업체별 유의사항 · 현장정리/날씨'
    // 처럼 파트로 묶어 보여준다. 파트 이름 바꾸기·추가·삭제·순서, 템플릿을 다른 파트로 옮기기는 '⚙️ 파트 편집'에서.
    // 설정은 서버(에어테이블 공지파트설정 표, 한 칸에 JSON) 한 곳에 두고, 이 기기에도 복사해 두어 바로 그린다.
    // 템플릿은 글자(앞뒤 공백 뺀 것)로 파트를 찾는다. 파트가 없는 템플릿은 맨 아래 '미분류'로 모은다.
    // 칩을 눌러 공지에 넣고 빼는 동작은 예전 그대로다.
    const NOTICE_PARTS_GET_URL = `${n8nBase}/webhook/film-notice-parts`;
    const NOTICE_PARTS_SAVE_URL = `${n8nBase}/webhook/film-notice-parts-save`;
    const NOTICE_EDIT_URL = `${n8nBase}/webhook/film-notice-edit`;
    const NOTICE_DELETE_URL = `${n8nBase}/webhook/film-notice-delete`;
    // 지금 보고 있는 파트 탭 (두 화면이 같이 쓴다). 파트 id, 또는 '미분류'
    let noticePartTab = (() => { try { return localStorage.getItem('noticePartTab') || ''; } catch (e) { return ''; } })();
    const NOTICE_PARTS_CACHE_KEY = 'noticePartConfig';
    let noticePartConfig = (() => {
        try { const c = JSON.parse(localStorage.getItem(NOTICE_PARTS_CACHE_KEY) || 'null'); if (c && Array.isArray(c.parts)) return c; } catch (e) { /* 무시 */ }
        return { parts: [], assign: {} };
    })();
    let noticePartEditMode = false;
    let noticePartsLoaded = false;
    const 공지키 = (text) => String(text || '').trim();
    const escNotice = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    function setNoticePartConfig(cfg) {
        noticePartConfig = { parts: Array.isArray(cfg.parts) ? cfg.parts : [], assign: (cfg.assign && typeof cfg.assign === 'object') ? cfg.assign : {} };
        try { localStorage.setItem(NOTICE_PARTS_CACHE_KEY, JSON.stringify(noticePartConfig)); } catch (e) { /* 무시 */ }
    }
    async function loadNoticeParts() {
        try {
            const res = await fetchWithTimeout(`${NOTICE_PARTS_GET_URL}?_t=${Date.now()}`, { cache: 'no-store' });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const cfg = await res.json();
            if (cfg && Array.isArray(cfg.parts)) { setNoticePartConfig(cfg); noticePartsLoaded = true; renderNoticeQuickTags(); }
        } catch (e) {
            console.warn('공지 파트 불러오기 실패 - 이 기기에 저장된 것으로 보여줍니다', e);
        }
    }
    // 바꿀 때마다 통째로 저장. 실패하면 화면은 그대로 두고 알려준다 (다음 변경 때 다시 통째로 보낸다)
    async function saveNoticeParts() {
        setNoticePartConfig(noticePartConfig);
        try {
            const res = await fetchWithTimeout(NOTICE_PARTS_SAVE_URL, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ config: noticePartConfig })
            });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return true;
        } catch (e) {
            console.error(e);
            showToast('파트 설정을 서버에 저장하지 못했습니다. 인터넷 확인 후 다시 바꿔 주세요.', 'danger');
            return false;
        }
    }
    function noticePartOf(text) {
        const id = noticePartConfig.assign[공지키(text)];
        return noticePartConfig.parts.some(p => p.id === id) ? id : '';
    }

    // 템플릿 등록 칸 위에 '어느 파트에 넣을지' 고르는 칸 (두 화면 모두)
    function renderNoticePartSelects() {
        [['detailCustomNoticeTagInput', 'detailNoticePartSelect'], ['customNoticeTagInput', 'newNoticePartSelect']].forEach(([inputId, selId]) => {
            const input = document.getElementById(inputId);
            if (!input) return;
            const wrap = input.parentElement;
            let sel = document.getElementById(selId);
            if (!noticePartConfig.parts.length) { if (sel) sel.remove(); return; }
            if (!sel) {
                sel = document.createElement('select');
                sel.id = selId;
                sel.className = 'notice-part-select';
                wrap.style.flexWrap = 'wrap';
                wrap.insertBefore(sel, wrap.firstChild);
            }
            const prev = sel.value;
            sel.innerHTML = noticePartConfig.parts.map((p, i) => `<option value="${escNotice(p.id)}">${i + 1}. ${escNotice(p.name)} 에 등록</option>`).join('') + `<option value="">미분류 에 등록</option>`;
            // 기본은 지금 보고 있는 파트 탭 (미분류 탭이면 미분류)
            const tabPart = noticePartTab === '미분류' ? '' : (noticePartConfig.parts.some(p => p.id === noticePartTab) ? noticePartTab : null);
            sel.value = tabPart !== null ? tabPart : (noticePartConfig.parts.some(p => p.id === prev) ? prev : noticePartConfig.parts[0].id);
        });
    }

    // 특정 칩 컨테이너 하나를 지정된 textarea 기준으로 렌더링
    function renderQuickTagsInto(containerId, textareaId) {
        const container = document.getElementById(containerId);
        if (!container) return;
        container.innerHTML = "";

        if (globalQuickNotices.length === 0) {
            container.innerHTML = `<span style="font-size: 12px; color: var(--text-muted); padding: 4px;">에어테이블에 등록된 공지 템플릿이 없습니다. 아래에서 새로 등록해 보세요!</span>`;
            return;
        }

        // 현재 textarea에 입력된 텍스트 수집해서 칩 active 상태 복원용 비교군 생성
        const textarea = document.getElementById(textareaId);
        const lines = textarea ? textarea.value.split('\n').map(l => l.trim()).filter(l => l !== "") : [];

        const makeChip = (text) => {
            const span = document.createElement('span');
            span.className = 'notice-tag';
            span.textContent = text;

            // 만약 이미 textarea에 들어가 있는 공지라면 액티브 상태로 렌더링
            if (lines.includes(text)) {
                span.classList.add('active');
            }

            span.onclick = function() {
                toggleNoticeTag(this, text, textareaId);
            };
            return span;
        };

        const parts = noticePartConfig.parts;
        if (!parts.length) {
            // 파트 설정이 아직 없으면 예전처럼 한 덩어리로
            container.classList.add('notice-quick-tags');
            globalQuickNotices.forEach(text => container.appendChild(makeChip(text)));
            return;
        }
        container.classList.remove('notice-quick-tags');

        // 위쪽 도구줄: 파트 편집 켜고 끄기
        const bar = document.createElement('div');
        bar.className = 'notice-part-bar';
        bar.innerHTML = noticePartEditMode
            ? `<span class="notice-part-bar-hint">✏️ 로 글을 고치고, 오른쪽 칸에서 파트를 옮기세요.</span><button type="button" class="notice-part-edit-btn on">✅ 편집 끝</button>`
            : `<button type="button" class="notice-part-edit-btn">⚙️ 파트 편집</button>`;
        bar.querySelector('button').onclick = () => { noticePartEditMode = !noticePartEditMode; renderNoticeQuickTags(); };
        container.appendChild(bar);

        const groups = parts.map(p => ({ id: p.id, part: p, texts: [] }));
        const loose = [];
        globalQuickNotices.forEach(text => {
            const id = noticePartOf(text);
            const g = id && groups.find(x => x.id === id);
            if (g) g.texts.push(text); else loose.push(text);
        });
        const all = [...groups];
        if (loose.length) all.push({ id: '미분류', part: null, texts: loose });
        // 파트를 탭으로: 한 번에 한 파트만 보여서 길게 내려 읽지 않아도 된다 (2026-10-14)
        if (!all.some(g => g.id === noticePartTab)) noticePartTab = all[0].id;
        const cur = all.find(g => g.id === noticePartTab);
        const gi = groups.indexOf(cur);

        const tabs = document.createElement('div');
        tabs.className = 'notice-part-tabs';
        all.forEach((g, i) => {
            const on = lines.filter(l => g.texts.some(t => t.trim() === l)).length;
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'notice-part-tab' + (g === cur ? ' active' : '') + (g.part ? '' : ' loose');
            btn.innerHTML = `${g.part ? `${i + 1}. ${escNotice(g.part.name)}` : '미분류'} <span class="cnt">${on ? `✓${on}/` : ''}${g.texts.length}</span>`;
            btn.onclick = () => {
                noticePartTab = g.id;
                try { localStorage.setItem('noticePartTab', g.id); } catch (e) { /* 무시 */ }
                renderNoticeQuickTags();
            };
            tabs.appendChild(btn);
        });
        if (noticePartEditMode) {
            const add = document.createElement('button');
            add.type = 'button';
            add.className = 'notice-part-tab add';
            add.textContent = '+ 파트 추가';
            add.onclick = addNoticePart;
            tabs.appendChild(add);
        }
        container.appendChild(tabs);

        const box = document.createElement('div');
        box.className = 'notice-part' + (cur.part ? '' : ' loose');
        if (noticePartEditMode && cur.part) {
            const head = document.createElement('div');
            head.className = 'notice-part-head';
            head.innerHTML = `<span class="notice-part-name">${gi + 1}. ${escNotice(cur.part.name)}</span>`;
            const tools = document.createElement('span');
            tools.className = 'notice-part-tools';
            tools.innerHTML = `<button type="button" title="이름 바꾸기">✏️ 이름</button><button type="button" title="앞으로" ${gi === 0 ? 'disabled' : ''}>◀</button><button type="button" title="뒤로" ${gi === parts.length - 1 ? 'disabled' : ''}>▶</button><button type="button" title="파트 삭제">🗑</button>`;
            const [bRename, bUp, bDown, bDel] = tools.querySelectorAll('button');
            bRename.onclick = () => renameNoticePart(cur.part.id);
            bUp.onclick = () => moveNoticePart(cur.part.id, -1);
            bDown.onclick = () => moveNoticePart(cur.part.id, 1);
            bDel.onclick = () => deleteNoticePart(cur.part.id, cur.texts.length);
            head.appendChild(tools);
            box.appendChild(head);
        }

        if (noticePartEditMode) {
            // 편집 중: 템플릿마다 ✏️(글 고치기) + 파트 고르는 칸
            const list = document.createElement('div');
            list.className = 'notice-part-move-list';
            cur.texts.forEach(text => {
                const row = document.createElement('div');
                row.className = 'notice-part-move-row';
                const label = document.createElement('span');
                label.textContent = text;
                const edit = document.createElement('button');
                edit.type = 'button';
                edit.className = 'notice-text-edit-btn';
                edit.title = '글 고치기';
                edit.textContent = '✏️';
                edit.onclick = () => editNoticeTemplate(text);
                // 🗑 템플릿 지우기 (11/16 사장님: 비슷한 공지가 겹쳐서 정리)
                const del = document.createElement('button');
                del.type = 'button';
                del.className = 'notice-text-edit-btn notice-text-del-btn';
                del.title = '템플릿 지우기';
                del.textContent = '🗑';
                del.onclick = () => deleteNoticeTemplate(text);
                const sel = document.createElement('select');
                sel.innerHTML = parts.map((p, i) => `<option value="${escNotice(p.id)}">${i + 1}. ${escNotice(p.name)}</option>`).join('') + `<option value="">미분류</option>`;
                sel.value = cur.part ? cur.part.id : '';
                sel.onchange = () => moveNoticeToPart(text, sel.value);
                row.appendChild(label);
                row.appendChild(edit);
                row.appendChild(del);
                row.appendChild(sel);
                list.appendChild(row);
            });
            if (!cur.texts.length) list.innerHTML = `<div class="notice-part-empty">아직 템플릿이 없습니다.</div>`;
            box.appendChild(list);
        } else {
            const chips = document.createElement('div');
            chips.className = 'notice-quick-tags';
            cur.texts.forEach(text => {
                const chip = makeChip(text);
                // 탭에 '✓ 넣은 수' 가 바로 바뀌게 다시 그린다
                chip.onclick = function() { toggleNoticeTag(this, text, textareaId); renderNoticeQuickTags(); };
                chips.appendChild(chip);
            });
            if (!cur.texts.length) chips.innerHTML = `<span class="notice-part-empty">아직 템플릿이 없습니다. 위 칸에서 이 파트를 골라 등록하세요.</span>`;
            box.appendChild(chips);
        }
        container.appendChild(box);
    }

    // 템플릿 글 고치기 (편집 중 ✏️). 서버의 템플릿 글을 바꾸고, 파트 배정과 지금 쓰고 있는 공지 칸의 같은 줄도 같이 바꾼다.
    // 이미 다른 현장에 저장된 공지는 그 현장의 글이라 그대로 둔다.
    async function editNoticeTemplate(oldText) {
        const input = prompt('템플릿 글을 고쳐 주세요:', oldText.trim());
        if (input === null) return;
        const newText = input.trim();
        if (!newText || newText === oldText.trim()) return;
        if (globalQuickNotices.some(t => t !== oldText && t.trim() === newText)) { showToast('같은 글의 템플릿이 이미 있습니다.', 'warning'); return; }
        showLoading('템플릿 고치는 중...');
        try {
            const res = await fetchWithTimeout(NOTICE_EDIT_URL, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ oldText: oldText.trim(), newText })
            });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const i = globalQuickNotices.indexOf(oldText);
            if (i !== -1) globalQuickNotices[i] = newText;
            const oldKey = 공지키(oldText);
            if (noticePartConfig.assign[oldKey]) {
                noticePartConfig.assign[newText] = noticePartConfig.assign[oldKey];
                delete noticePartConfig.assign[oldKey];
                saveNoticeParts();
            }
            ['detailProjectNotice', 'newProjectNotice'].forEach(id => {
                const ta = document.getElementById(id);
                if (!ta || !ta.value) return;
                ta.value = ta.value.split('\n').map(l => l.trim() === oldKey ? newText : l).join('\n');
            });
            refreshListCacheFromMemory();
            renderNoticeQuickTags();
            showToast('템플릿을 고쳤습니다.');
        } catch (e) {
            console.error(e);
            showToast('템플릿을 고치지 못했습니다. 다시 시도해 주세요.', 'danger');
        } finally {
            hideLoading();
        }
    }

    // 템플릿 지우기 — 서버(자주쓰는공지 표)에서 그 글 한 줄을 지운다. 이미 현장에 넣어 둔 공지는 그 현장의 글이라 그대로 둔다
    async function deleteNoticeTemplate(text) {
        const t = String(text || '').trim();
        if (!t) return;
        if (!confirm('이 공지 템플릿을 지울까요?\n\n「' + t + '」\n\n이미 현장에 넣어 둔 공지는 그대로 남습니다.')) return;
        showLoading('템플릿 지우는 중...');
        try {
            const res = await fetchWithTimeout(NOTICE_DELETE_URL, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text: t })
            });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const i = globalQuickNotices.indexOf(text);
            if (i !== -1) globalQuickNotices.splice(i, 1);
            const key = 공지키(text);
            if (!globalQuickNotices.some(x => 공지키(x) === key) && noticePartConfig.assign[key]) {
                delete noticePartConfig.assign[key];
                saveNoticeParts();
            }
            refreshListCacheFromMemory();
            renderNoticeQuickTags();
            showToast('템플릿을 지웠습니다.');
        } catch (e) {
            console.error(e);
            showToast('템플릿을 지우지 못했습니다. 다시 시도해 주세요.', 'danger');
        } finally {
            hideLoading();
        }
    }

    function addNoticePart() {
        const name = (prompt('새 파트 이름을 입력해 주세요:') || '').trim();
        if (!name) return;
        if (noticePartConfig.parts.some(p => p.name === name)) { showToast('같은 이름의 파트가 이미 있습니다.', 'warning'); return; }
        const id = 'p' + Date.now().toString(36);
        noticePartConfig.parts.push({ id, name });
        noticePartTab = id;  // 만든 파트 탭으로 바로 간다
        try { localStorage.setItem('noticePartTab', id); } catch (e) { /* 무시 */ }
        renderNoticeQuickTags();
        saveNoticeParts();
    }
    function renameNoticePart(id) {
        const part = noticePartConfig.parts.find(p => p.id === id);
        if (!part) return;
        const name = (prompt('파트 이름을 바꿔 주세요:', part.name) || '').trim();
        if (!name || name === part.name) return;
        if (noticePartConfig.parts.some(p => p.id !== id && p.name === name)) { showToast('같은 이름의 파트가 이미 있습니다.', 'warning'); return; }
        part.name = name;
        renderNoticeQuickTags();
        saveNoticeParts();
    }
    function moveNoticePart(id, dir) {
        const arr = noticePartConfig.parts;
        const i = arr.findIndex(p => p.id === id), j = i + dir;
        if (i < 0 || j < 0 || j >= arr.length) return;
        [arr[i], arr[j]] = [arr[j], arr[i]];
        renderNoticeQuickTags();
        saveNoticeParts();
    }
    function deleteNoticePart(id, count) {
        const part = noticePartConfig.parts.find(p => p.id === id);
        if (!part) return;
        const msg = count ? `"${part.name}" 파트를 지울까요?\n안에 있는 템플릿 ${count}개는 지워지지 않고 '미분류'로 옮겨집니다.` : `"${part.name}" 파트를 지울까요?`;
        if (!confirm(msg)) return;
        noticePartConfig.parts = noticePartConfig.parts.filter(p => p.id !== id);
        Object.keys(noticePartConfig.assign).forEach(k => { if (noticePartConfig.assign[k] === id) delete noticePartConfig.assign[k]; });
        renderNoticeQuickTags();
        saveNoticeParts();
    }
    function moveNoticeToPart(text, id) {
        const k = 공지키(text);
        if (id) noticePartConfig.assign[k] = id; else delete noticePartConfig.assign[k];
        renderNoticeQuickTags();
        saveNoticeParts();
    }

    // 실시간 공지 템플릿 에어테이블 저장 및 웹 등록
    window.addNewNoticeTemplateTag = async function(inputId, textareaId) {
        inputId = inputId || 'customNoticeTagInput';
        textareaId = textareaId || 'newProjectNotice';
        const containerId = { newProjectNotice: 'noticeQuickTags', detailProjectNotice: 'detailNoticeQuickTags' }[textareaId];

        const input = document.getElementById(inputId);
        const text = input.value.trim();
        if (!text) return;

        if (globalQuickNotices.includes(text)) {
            showToast("이미 등록된 공지 템플릿입니다.", "warning");
            input.value = "";
            return;
        }

        showLoading("새 공지 템플릿을 등록하는 중...");
        try {
            const response = await fetchWithTimeout("https://primary-production-a6fa.up.railway.app/webhook/film-notice-create", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ noticeText: text })
            });

            if (!response.ok) throw new Error("공지 등록 실패");

            // 성공 시 캐시 반영 및 칩 즉각 재생성 (양쪽 화면 모두)
            // 고른 파트에 넣는다 (파트 설정이 있을 때만)
            const partSel = document.getElementById(inputId === 'detailCustomNoticeTagInput' ? 'detailNoticePartSelect' : 'newNoticePartSelect');
            if (partSel && partSel.value) {
                noticePartConfig.assign[공지키(text)] = partSel.value;
                saveNoticeParts();
            }
            globalQuickNotices.push(text);
            renderNoticeQuickTags(globalQuickNotices);

            // 새로 생성된 칩을, 등록을 요청한 화면의 textarea에만 자동으로 클릭/활성화 처리
            const container = document.getElementById(containerId);
            const newChip = container ? Array.from(container.querySelectorAll('.notice-tag')).find(el => el.textContent === text) : null;
            if (newChip) {
                toggleNoticeTag(newChip, text, textareaId);
            }

            input.value = "";
            showToast("공지 템플릿이 에어테이블에 실시간 등록되었습니다.", "success");
        } catch (error) {
            console.error(error);
            showToast("공지 템플릿 등록에 실패했습니다.", "danger");
        } finally {
            hideLoading();
        }
    };


    function renderProjectGrid() {
        projectGrid.innerHTML = "";

        const getFields = (p) => p.fields ? p.fields : p;
        const activeList = globalProjectList.filter(p => !getFields(p).보관함);
        const archivedList = globalProjectList.filter(p => getFields(p).보관함);

        renderArchiveToggleBar(archivedList.length);

        const projects = showArchivedProjects ? archivedList : activeList;

        if (!projects || projects.length === 0) {
            projectGrid.innerHTML = showArchivedProjects
                ? `<div class="empty-state">보관된 현장이 없습니다.</div>`
                : `<div class="empty-state">진행 중인 현장이 없습니다. 새 현장을 개설해 주세요.</div>`;
            return;
        }

        // 최신(나중에 등록된) 현장이 위로 오도록 시공일자 내림차순 정렬.
        // 시공일 미정(견적 앱에서 날짜 없이 만든 현장)은 맨 위 - 날짜를 채워야 할 현장이라 눈에 띄어야 한다.
        // 미정끼리는 나중에 만든 것이 위.
        const sortedProjects = [...projects].sort((a, b) => {
            const fieldsA = a.fields ? a.fields : a;
            const fieldsB = b.fields ? b.fields : b;
            const dateA = fieldsA.시공일자 || "";
            const dateB = fieldsB.시공일자 || "";
            if (!dateA !== !dateB) return dateA ? 1 : -1;
            if (!dateA) return String(fieldsB.createdTime || b.createdTime || "").localeCompare(String(fieldsA.createdTime || a.createdTime || ""));
            return dateB.localeCompare(dateA);
        });

        sortedProjects.forEach(project => {
            // Airtable 노드 버전에 따라 fields 주머니가 있을 수도, 없을 수도 있으므로 유연하게 자동 감지합니다.
            const fields = project.fields ? project.fields : project;
            const recordId = project.id;


            const card = document.createElement('div');
            card.className = 'project-card';
            card.addEventListener('click', () => showProjectDetail(recordId, { useCache: true }));

            const workersText = fields.시공기사 || "미정";
            const archiveBtnHtml = showArchivedProjects
                ? `<button class="card-btn secondary" onclick="event.stopPropagation(); toggleProjectArchive('${recordId}', false)">📤 보관 해제</button>`
                : `<button class="card-btn secondary" onclick="event.stopPropagation(); toggleProjectArchive('${recordId}', true)">📦 보관</button>`;

            const cardTitle = splitProjectTitle(fields.현장명);
            card.innerHTML = `
                <div class="card-header-info">
                    <span class="card-date-badge">🗓️ ${fields.시공일자 || '미지정'}</span>
                    <h3 class="card-title">${cardTitle.main}${cardTitle.sub ? `<span class="card-title-sub">${cardTitle.sub}</span>` : ''}</h3>
                     <div class="card-workers">👷 기사: ${workersText}</div>
                    <div class="card-progress" id="progress-${recordId}"></div>
                </div>
                <div class="card-footer-btns">
                    <button class="card-btn secondary" onclick="event.stopPropagation(); openProjectPhotoGallery('${recordId}', '${(fields.현장명 || '').replace(/'/g, "\\'")}')">📷 사진</button>
                    <button class="card-btn secondary" onclick="event.stopPropagation(); openRawPhotoCapture('${recordId}', '${(fields.현장명 || '').replace(/'/g, "\\'")}')">📸 원본</button>
                    <button class="card-btn secondary" onclick="event.stopPropagation(); window.open('${SETTLE_APP_BASE_URL}?site=${recordId}', '_blank', 'noopener')">💰 현장견적</button>
                    ${archiveBtnHtml}
                    ${showArchivedProjects ? '' : '<button class="card-btn primary">업무 ▶</button>'}
                </div>
            `;
            projectGrid.appendChild(card);
            renderProjectProgressBadge(recordId);
        });
    }

    // 카드의 진행률 배지 렌더링 - 목록 조회 한 번에 서버에서 프로젝트별로 미리 계산해서 오기 때문에
    // (예전처럼 카드마다 따로 상세조회를 안 해도 됨 - 진행률 배지 때문에 목록 열 때마다 실행이 여러 번 몰리던 문제 해결)
    function renderProjectProgressBadge(recordId) {
        const el = document.getElementById(`progress-${recordId}`);
        if (!el) return;
        const cached = projectProgressCache.get(recordId);

        if (cached && cached !== 'error') {
            const { done, total } = cached;
            const pct = total > 0 ? Math.round((done / total) * 100) : 0;
            // 미완료 품목이 있으면, 바로 그 품목만 골라서 보여주는 화면으로 점프하는 링크를 같이 표시
            const incompleteLinkHtml = (total > 0 && done < total)
                ? `<span class="card-progress-incomplete-link" onclick="event.stopPropagation(); openProjectIncompleteView('${recordId}')">⚠️ 미완료 보기</span>`
                : '';
            el.innerHTML = `
                <div class="card-progress-bar"><div class="card-progress-fill" style="width:${pct}%;"></div></div>
                <span class="card-progress-text">${done}/${total} 완료</span>
                ${incompleteLinkHtml}
            `;
            return;
        }

        // 작업이 아직 하나도 없는 신규 현장 등, 서버 집계에 없는 경우
        el.innerHTML = `<span class="card-progress-text muted">0/0 완료</span>`;
    }

    // 현장 목록 상단의 "보관함 보기" 토글 바 렌더링
    function renderArchiveToggleBar(archivedCount) {
        let bar = document.getElementById('archiveToggleBar');
        if (!bar) {
            bar = document.createElement('div');
            bar.id = 'archiveToggleBar';
            bar.className = 'archive-toggle-bar';
            projectGrid.parentElement.insertBefore(bar, projectGrid);
        }
        if (showArchivedProjects) {
            bar.innerHTML = `<button type="button" class="archive-toggle-btn" onclick="toggleArchivedView()">← 활성 현장으로 돌아가기</button>`;
        } else {
            bar.innerHTML = archivedCount > 0
                ? `<button type="button" class="archive-toggle-btn" onclick="toggleArchivedView()">📦 보관함 보기 (${archivedCount})</button>`
                : '';
        }
    }

    // 보관함 보기 <-> 활성 현장 보기 전환
    window.toggleArchivedView = function() {
        showArchivedProjects = !showArchivedProjects;
        renderProjectGrid();
    };

    // 현장 보관/보관 해제
    window.toggleProjectArchive = async function(recordId, archived) {
        const project = globalProjectList.find(p => p.id === recordId);
        const projectName = project ? (project.fields ? project.fields : project).현장명 : "이 현장";
        const confirmMsg = archived
            ? `"${projectName}"을(를) 보관하시겠습니까? 현장 목록에서 안 보이게 되며, 보관함에서 언제든 다시 꺼낼 수 있습니다.`
            : `"${projectName}"을(를) 보관에서 해제하시겠습니까? 다시 활성 현장 목록에 표시됩니다.`;
        if (!confirm(confirmMsg)) return;

        showLoading(archived ? "현장을 보관하는 중..." : "보관을 해제하는 중...");
        try {
            const response = await fetchWithTimeout(API_SAVE_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    type: 'toggle_project_archive',
                    projectCode: recordId,
                    archived: archived
                })
            });
            if (!response.ok) throw new Error("보관 상태 변경 오류");

            // 로컬 캐시에도 즉시 반영해서 재조회 없이 바로 리렌더링
            if (project) {
                if (project.fields) project.fields.보관함 = archived;
                else project.보관함 = archived;
            }
            renderProjectGrid();
            refreshListCacheFromMemory();
            showToast(archived ? "현장을 보관했습니다." : "보관을 해제했습니다.");
        } catch (error) {
            console.error(error);
            showToast("보관 상태 변경에 실패했습니다.", "danger");
        } finally {
            hideLoading();
        }
    };

    // "아파트명 + 동호수" 형태의 현장명을 갤러리 제목 2줄(단지명 / 동호수)로 나눠줌.
    // 끝에 붙는 "OOO동" 또는 "OOO동 OOO호"만 둘째 줄로 떼어내고, 그 패턴이 없으면 한 줄로만 표시
    function splitProjectTitle(name) {
        const str = (name || '').trim();
        const m = str.match(/^(.*?)\s+(\d+\s*동(?:\s*\d+\s*호)?)$/);
        if (m) return { main: m[1].trim(), sub: m[2].trim() };
        return { main: str || '현장', sub: '' };
    }

    // 현장 사진 갤러리: 시공 완료된 사진만 모아서 구역별로 훑어볼 수 있게 보여줌 (예전 현장 기억 안 날 때 용도)
    // defaultType을 넘기면 그 종류만 체크된 상태로 열림 (예: '원본사진 보기' 버튼은 '원본'만 체크해서 진입)
    window.openProjectPhotoGallery = async function(recordId, projectName, defaultType) {
        galleryActiveRecordId = recordId;
        galleryActiveProjectName = projectName || '';
        const title = splitProjectTitle(projectName);
        document.getElementById('galleryModalTitleMain').textContent = title.main;
        document.getElementById('galleryModalTitleSub').textContent = title.sub;
        document.getElementById('photoGalleryModal').style.display = 'flex';
        document.getElementById('galleryZoneTabs').innerHTML = '';
        document.getElementById('galleryPhotoGrid').innerHTML = `<div class="empty-state">사진을 불러오는 중...</div>`;

        // 열 때마다 기본값(시공사진만 체크, 원본사진 보기로 열었으면 원본만 체크)으로 초기화
        const dt = defaultType || '시공';
        galleryTypeFilter = { 시공: dt === '시공', 밑작업: dt === '밑작업', 원본: dt === '원본', 뒷정리: dt === '뒷정리' };
        document.getElementById('galleryTypeConstruction').checked = dt === '시공';
        document.getElementById('galleryTypePrep').checked = dt === '밑작업';
        document.getElementById('galleryTypeRaw').checked = dt === '원본';
        document.getElementById('galleryTypeCleanup').checked = dt === '뒷정리';

        showLoading("현장 사진을 불러오는 중...");
        try {
            const response = await fetchWithTimeout(`${API_DETAIL_URL}?code=${recordId}`);
            if (!response.ok) throw new Error("사진 조회 실패");
            const result = await response.json();
            const data = Array.isArray(result) ? result[0] : result;

            // 품목명 -> 구역 매핑 (시공품목 마스터 데이터 기준)
            const zoneByItem = {};
            (data.masterItems || []).forEach(item => {
                zoneByItem[item.품목명] = item.구역 || '기타';
            });

            const isValidPhoto = (p) => !!p && p.url && !p.url.includes('1x1.png') && !(p.filename && p.filename.includes('1x1.png'));

            // 뒷정리('한번에' 품목) 사진은 시공 사진과 섞지 않고 '현장정리' 구역으로 따로 모은다
            const 뒷정리품목 = new Set((data.masterItems || []).filter(item => item.작업방식 === '한번에').map(item => item.품목명));

            const photos = [];
            // 완료보고 여부와 상관없이, 찍혀서 이미 저장된 사진은 바로 갤러리에 보여줌
            // (임시저장 단계에서 찍은 사진도 완료보고 전까지 안 보이던 문제 수정)
            (data.tasks || []).forEach(task => {
                const fields = task.fields || {};
                if (뒷정리품목.has(fields.시공품목)) {
                    (fields.시공후사진 || []).forEach((photo, idx) => {
                        if (isValidPhoto(photo)) {
                            photos.push({ url: photo.url, 구역: '현장정리', 품목명: fields.시공품목 || '', type: '뒷정리', taskId: task.id, fieldName: '시공후사진', slotIndex: idx });
                        }
                    });
                    return;
                }
                const zone = zoneByItem[fields.시공품목] || '기타';
                // taskId/fieldName/slotIndex: 확대보기에서 삭제할 때 기사님 앱과 동일한 delete_photo 페이로드를 만들기 위한 좌표.
                // slotIndex는 Airtable 첨부 배열의 원래 인덱스(placeholder 슬롯 포함) = 기사님 앱의 슬롯 번호와 같음
                (fields.시공후사진 || []).forEach((photo, idx) => {
                    if (isValidPhoto(photo)) {
                        photos.push({ url: photo.url, 구역: zone, 품목명: fields.시공품목 || '', type: '시공', taskId: task.id, fieldName: '시공후사진', slotIndex: idx });
                    }
                });
                (fields.시공전사진 || []).forEach((photo, idx) => {
                    if (isValidPhoto(photo)) {
                        photos.push({ url: photo.url, 구역: zone, 품목명: fields.시공품목 || '', type: '밑작업', taskId: task.id, fieldName: '시공전사진', slotIndex: idx });
                    }
                });
            });

            // 원본사진: 기사 배정/작업목록과 무관하게 구역만 지정해서 바로 찍어둔 현장 사전상태 사진
            (data.rawPhotos || []).forEach(rp => {
                if (isValidPhoto(rp)) {
                    photos.push({ url: rp.url, 구역: rp.구역 || '기타', 품목명: '', type: '원본', rawId: rp.id || null }); // rawId: 원본사진 레코드ID (삭제용)
                }
            });

            galleryAllPhotos = photos;
            galleryActiveZone = '전체';
            renderGalleryZoneTabs();
            renderGalleryPhotoGrid();
        } catch (error) {
            console.error(error);
            document.getElementById('galleryPhotoGrid').innerHTML = `<div class="empty-state">사진을 불러오지 못했습니다.</div>`;
            showToast("현장 사진을 불러오지 못했습니다.", "danger");
        } finally {
            hideLoading();
        }
    };

    window.closePhotoGalleryModal = function() {
        document.getElementById('photoGalleryModal').style.display = 'none';
        galleryAllPhotos = [];
        galleryActiveRecordId = null;
        galleryActiveProjectName = '';
    };

    // 편집 기능 없이 사진만 보이는 외부 공유용 갤러리 링크 복사 (인테리어 업자 등에게 전달용)
    // - types: 지금 보고 있는 시공사진/밑작업 사진 체크 상태. 받는 쪽도 똑같은 사진을 본다.
    // - n: 현장명(base64url). 카톡 미리보기 카드 제목에 쓴다. 미리보기 봇은 JS를 실행하지 않아서
    //      페이지가 열린 뒤 제목을 바꿔봐야 소용없고, 링크에 실어 보내야 서버가 카드 제목을 만든다.
    //      (견적서 링크가 쓰는 방식과 같다. 한글을 그대로 넣으면 주소가 3~4배로 길어져 base64url 사용)
    window.copyGalleryShareLink = function() {
        if (!galleryActiveRecordId) return;
        const params = new URLSearchParams();
        if (galleryActiveProjectName) params.set('n', toBase64Url(galleryActiveProjectName));
        const types = [];
        if (galleryTypeFilter.시공) types.push('done');
        if (galleryTypeFilter.밑작업) types.push('prep');
        if (types.length) params.set('types', types.join(','));
        const query = params.toString();
        copyLink(`${GALLERY_APP_BASE_URL}/${galleryActiveRecordId}${query ? `?${query}` : ''}`);
    };

    /* ⬇ 사진 전체 다운로드 (12/16 사장님) — 지금 보이는 사진(체크한 종류·고른 구역 탭) 전부를 폰에 저장.
       withLabel: 사진 아래에 '구역 · 품목' 띠를 그려 넣어 저장 (구역표시 다운로드).
       사진은 Airtable 에 있고 CORS 가 열려 있어 fetch → canvas 로 그릴 수 있다.
       한 장씩 내려받는다 — 크롬이 처음 한 번 '여러 파일 다운로드 허용?' 을 물으면 허용을 눌러야 한다. */
    window.downloadGalleryPhotos = async function(withLabel) {
        const photos = galleryFilteredPhotos.slice();
        if (!photos.length) { showToast('내려받을 사진이 없습니다', 'error'); return; }
        const d = new Date(), 날 = String(d.getFullYear() % 100) + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') +
            '_' + String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0');
        let 된 = 0, 실패 = 0;
        for (let i = 0; i < photos.length; i++) {
            const p = photos[i];
            showLoading(`사진 내려받는 중... ${i + 1} / ${photos.length}${withLabel ? ' (구역표시)' : ''}`);
            try {
                const res = await fetchWithTimeout(p.url, {}, 30000);
                if (!res.ok) throw new Error('HTTP ' + res.status);
                let blob = await res.blob();
                if (withLabel) blob = await galleryLabelPhoto(blob, galleryPhotoLabel(p));
                // 파일 이름은 영문·숫자만 — 크롬은 한글 이름을 'download' 로 바꿔 버린다 (시험에서 확인). 구역은 구역표시 사진 안에 글씨로
                galleryDownloadBlob(blob, `site_${날}_${String(i + 1).padStart(2, '0')}${withLabel ? '_zone' : ''}.jpg`);
                된++;
                await new Promise(r => setTimeout(r, 450));   // 한꺼번에 몰리면 브라우저가 일부를 버린다
            } catch (e) {
                console.warn('사진 내려받기 실패', p.url, e);
                실패++;
            }
        }
        hideLoading();
        showToast(실패 ? `${된}장 저장, ${실패}장 실패 — 다시 눌러 보세요` : `${된}장 저장했습니다 (다운로드 폴더)`, 실패 ? 'error' : 'success');
    };
    function galleryPhotoLabel(p) {
        return [p.구역, p.품목명 && p.품목명 !== p.구역 ? p.품목명 : ''].filter(Boolean).join(' · ');
    }
    // 사진 아래쪽에 반투명 검은 띠 + 흰 글씨로 '거실 · 거실수납장'
    async function galleryLabelPhoto(blob, label) {
        const url = URL.createObjectURL(blob);
        try {
            const img = await new Promise((ok, no) => { const im = new Image(); im.onload = () => ok(im); im.onerror = no; im.src = url; });
            const w = img.naturalWidth, h = img.naturalHeight;
            const c = document.createElement('canvas'); c.width = w; c.height = h;
            const g = c.getContext('2d');
            g.drawImage(img, 0, 0);
            if (label) {
                let fs = Math.round(Math.min(w, h) * 0.06);
                g.font = `800 ${fs}px "Noto Sans KR", "Malgun Gothic", sans-serif`;
                while (fs > 12 && g.measureText(label).width > w * 0.9) { fs -= 2; g.font = `800 ${fs}px "Noto Sans KR", "Malgun Gothic", sans-serif`; }
                const band = Math.round(fs * 1.9);
                g.fillStyle = 'rgba(15, 23, 42, 0.72)';
                g.fillRect(0, h - band, w, band);
                g.fillStyle = '#fff';
                g.textAlign = 'center'; g.textBaseline = 'middle';
                g.fillText(label, w / 2, h - band / 2);
            }
            return await new Promise(ok => c.toBlob(b => ok(b || blob), 'image/jpeg', 0.92));
        } finally { URL.revokeObjectURL(url); }
    }
    function galleryDownloadBlob(blob, name) {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob); a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }

    // 한글을 base64url 로. URLSearchParams 가 다시 % 로 감싸지 않도록 +, /, = 를 빼고 -, _ 만 쓴다.
    function toBase64Url(text) {
        const bytes = new TextEncoder().encode(text);
        let bin = '';
        bytes.forEach(b => { bin += String.fromCharCode(b); });
        return btoa(bin).split('+').join('-').split('/').join('_').split('=').join('');
    }

    // 원본사진 캡처: 밑작업 기사 지정/작업목록 진입 없이, 구역만 골라서 바로 찍어 올리는 팀 공지용 사진
    // (현장소장 링크로 들어온 팀장님도 로그인 없이 그대로 사용 가능)
    // 2단계 구성: 1) 구역 선택 → 2) 촬영하기/앨범에서 선택 중 하나 고르기 (둘 다 명시적으로 지원)
    window.openRawPhotoCapture = function(recordId, projectName) {
        rawPhotoTargetProject = { id: recordId, name: projectName || '현장' };
        document.getElementById('rawPhotoZoneModalTitle').textContent = `📸 ${rawPhotoTargetProject.name} - 원본사진`;
        document.getElementById('rawPhotoFloorInput').value = '1'; // 열 때마다 1층으로 초기화
        showRawPhotoZoneStep();
        document.getElementById('rawPhotoZoneModal').style.display = 'flex';
    };

    /* ---------- 방문견적서 보기 (2026-10-18) ----------
       견적서는 일정 앱(현장관리)에서 현장에 이어 붙인다. 그 앱에서 [현장업무 열기] 로 넘어오면
       주소(#site=…&quote=…)에 견적코드가 실려 오고, 여기서는 현장별로 기억해 뒀다가 버튼으로 연다.
       코드가 없으면 버튼을 누를 때 물어본다 (길게 누르면 다른 견적서로 바꾼다). */
    const QUOTE_MAP_KEY = 'filmAdminQuoteByProject';
    const QUOTE_VIEW_BASE = 'https://songil.netlify.app/q/';
    // 정산 견적서(songil.netlify.app/s/…, 2026-11-16) 는 's:코드' 로 남긴다 — 일정 앱(sitenote quote_link.js)과 같은 꼴
    const SETTLE_VIEW_BASE = 'https://songil.netlify.app/s/';
    const SETTLE_HISTORY_URL = `${n8nBase}/webhook/settle-history`;
    function 정산코드인가(code) { return /^s:/.test(String(code || '')); }
    function 견적보기주소(code) { return 정산코드인가(code) ? SETTLE_VIEW_BASE + String(code).slice(2) : QUOTE_VIEW_BASE + code; }
    function 견적짧은주소(code) { return 정산코드인가(code) ? '/s/' + String(code).slice(2) : '/q/' + code; }
    function 견적코드뽑기(값) {
        const v = String(값 == null ? '' : 값).trim();
        if (!v) return '';
        const s = /\/s\/([A-Za-z0-9_-]+)/.exec(v) || /^s:([A-Za-z0-9_-]+)$/.exec(v);
        if (s) return 's:' + s[1];
        const m = /\/q\/([A-Za-z0-9_-]+)/.exec(v);
        if (m) return m[1];
        return /^[A-Za-z0-9_-]+$/.test(v) ? v : '';
    }
    function 견적맵읽기() {
        try { const j = JSON.parse(localStorage.getItem(QUOTE_MAP_KEY) || '{}'); return (j && typeof j === 'object') ? j : {}; }
        catch (e) { return {}; }
    }
    function 견적코드저장(projectCode, code) {
        if (!projectCode) return;
        const map = 견적맵읽기();
        const c = 견적코드뽑기(code);
        if (c) map[projectCode] = c; else delete map[projectCode];
        try { localStorage.setItem(QUOTE_MAP_KEY, JSON.stringify(map)); } catch (e) { /* 저장 못 해도 이번 한 번은 연다 */ }
        갱신_견적버튼();
        // 지금 보는 현장에 견적서를 새로 이으면, 빈 샤시 종류·길이를 견적에서 채운다 (시간 기록용, 2026-10-24)
        if (c && projectCode === activeProjectCode && currentDetailData && 견적시간채운현장) 견적으로시간정보채우기(projectCode);
    }
    function 견적코드읽기(projectCode) { return 견적맵읽기()[projectCode] || ''; }

    /* 🧑‍🔧 기사별 일감·배정 경고 (2026-11-13 사장님: 필름 시공 하자율을 낮추려고 시공량을 페이에 맞춘다).
       기사 한 사람의 일 = 품목 값(견적 인건비) 중 밑작업 ⅓ · 시공 ⅔ — 현장마다 바꿀 수 있다 (밑작업비율) (한 번에 하는 품목은 담당 한 명이 다).
       기준 = 페이 × 이 현장 날수 × (1 + 이득 비율). 값·페이·비율은 일정 앱이 계산해 주소(&plan=)로 넘긴다 — 현장마다 기억.
       { r: 이득 비율 %, p: { 이름: [페이 만, 날수] }, v: { 품목: 원 }, o: [한 번에 품목] } */
    const LABOR_PLAN_KEY = 'filmAdminLaborPlan';
    function 일감계획저장(projectCode, b64) {
        try {
            const bin = atob(String(b64).replace(/-/g, '+').replace(/_/g, '/'));
            const plan = JSON.parse(decodeURIComponent(escape(bin)));
            if (!plan || typeof plan !== 'object' || !plan.v) return;
            const all = JSON.parse(localStorage.getItem(LABOR_PLAN_KEY) || '{}');
            all[projectCode] = Object.assign(plan, { at: Date.now() });
            localStorage.setItem(LABOR_PLAN_KEY, JSON.stringify(all));
        } catch (e) { /* 계획 없이도 배정은 된다 */ }
    }
    /* 일감 계획은 이 폰의 일정 앱(현장관리) 데이터에서 바로 만든다 (2026-11-13 사장님: 배정 화면에서 보면서 조정).
       두 앱이 같은 주소(jayunsu22.github.io)라 일정 앱 저장소(localStorage 'sitenote.v1')를 읽을 수 있다:
       이 현장(adminId)과 이은 일정 앱 현장 → 견적서·이득 비율·날마다 인원, 설정 › 팀원 일당.
       견적서는 받아서 일정 앱과 같은 코드(sitenote share.js · quote_link.js)로 품목 값을 낸다. 일정 앱 현장이 없으면 주소로 받은 계획(&plan=) */
    const 견적값캐시 = {};   // 견적코드 → { at, q, busy }
    function 일정앱현장(projectCode) {
        try {
            const st = JSON.parse(localStorage.getItem('sitenote.v1') || '{}');
            const site = (st.sites || []).find(x => x && x.adminId === projectCode && !x.deleted);
            return site ? { site, settings: st.settings || {} } : null;
        } catch (e) { return null; }
    }
    function 일감계획(projectCode) {
        const SN = window.Share, QL = window.QuoteLink, link = 일정앱현장(projectCode);
        if (SN && QL && link && currentDetailData) {
            const { site, settings } = link;
            const code = site.quoteCode || 견적코드읽기(projectCode);
            if (code) {
                const c = 견적값캐시[code];
                if (!c || (!c.busy && Date.now() - c.at > (c.err ? 60000 : 10 * 60000))) {
                    견적값캐시[code] = Object.assign({}, c || {}, { busy: true, at: Date.now() });
                    QL.견적받기(code, { fetchFn: (u, o) => fetch(u, o) }).then(q => { 견적값캐시[code] = { at: Date.now(), q }; renderZoneAssignBoard(); try { if (activeProjectCode === projectCode) renderBoardAssignments(); } catch (e) { /* 배정표는 다음에 */ } })
                        .catch(() => { 견적값캐시[code] = { at: Date.now(), err: true }; });
                }
                const q = c && c.q;
                if (q) {
                    const masters = currentDetailData.masterItems || [];
                    const pv = QL.품목값(q.라인들, masters.map(m => m && m.품목명), SN.quoteLaborOf(q).factor, 견적짝선택(code));
                    const p = {}, people = settings.people || {};
                    (site.days || []).forEach(d => (d && d.staff || []).forEach(n => {
                        n = String(n || '').trim(); if (!n) return;
                        p[n] = [parseInt(SN.personOf(people, n).pay, 10) || 0, ((p[n] || [0, 0])[1]) + 1];
                    }));
                    const qlo = SN.quoteLaborOf(q);
                    const lp = SN.laborPlan(Object.assign({}, site, { quoteLabor: { code, labor: qlo.labor, adj: qlo.adj, sum: qlo.sum } }), settings);
                    // 📅 날마다 나오는 사람 (11/13 A안) — k = 날짜(없으면 d순번)
                    const d = (site.days || []).map((x, i) => ({ k: (x && x.date) || ('d' + i), date: (x && x.date) || '',
                        s: ((x && x.staff) || []).map(n => String(n || '').trim()).filter(Boolean) })).filter(x => x.s.length);
                    // 🔗 이 견적서에서 기억한 짝으로 맞춘 줄 (11/14 짝 지우기)
                    const used = {};
                    (q.라인들 || []).forEach(l => { const a = l && QL.짝기억찾기 && QL.짝기억찾기(l.구역, l.품목명); if (a) used[String(l.구역 || '').trim() + '|' + String(l.품목명 || '').split(' (')[0].trim()] = a; });
                    return { r: SN.profitRateOf(site, settings), p, d, used, pairs: pv.줄짝 || [], v: pv.값, o: masters.filter(m => m && m.작업방식 === '한번에').map(m => m.품목명),
                        miss: pv.짝없음, budget: lp, code, site: SN.titleLine(site) };
                }
                if (c && c.err) return null;   // 못 받았으면 '읽는 중' 대신 이유를 보인다 (1분 뒤 다시)
                return { loading: true };
            }
        }
        try { return (JSON.parse(localStorage.getItem(LABOR_PLAN_KEY) || '{}'))[projectCode] || null; } catch (e) { return null; }
    }
    /* 📅 날짜별 일감 (2026-11-13 사장님 A안): 품목·단계마다 '하는 날'. 그날 기준 = 그날 페이 × (1 + 이득 비율).
       하루만 나오는 기사는 그날로 자동, 여러 날 나오는 기사는 품목마다 고른다 — 이 기기에 현장별로 기억 (filmAdminWorkDay).
       날 탭을 연 채로 배정하면 그날로 정해진다 */
    const WORK_DAY_KEY = 'filmAdminWorkDay';
    let 일감날 = '';   // '' = 전체, 아니면 날 키 (plan.d[].k)
    let 일감칩 = [];   // 그린 품목 줄 (날 고르기 버튼이 순번으로 가리킨다)
    function 날목록(plan) { return plan && Array.isArray(plan.d) ? plan.d : []; }
    function 하는날모음() { try { return (JSON.parse(localStorage.getItem(WORK_DAY_KEY) || '{}'))[activeProjectCode] || {}; } catch (e) { return {}; } }
    function 하는날저장(item, stage, k) {
        try {
            const all = JSON.parse(localStorage.getItem(WORK_DAY_KEY) || '{}');
            const m = all[activeProjectCode] = all[activeProjectCode] || {};
            if (k) m[item + '|' + stage] = k; else delete m[item + '|' + stage];
            localStorage.setItem(WORK_DAY_KEY, JSON.stringify(all));
        } catch (e) { /* 이번 화면에서만 */ }
    }
    function 나오는날(plan, who) { return 날목록(plan).filter(d => d.s.indexOf(who) >= 0).map(d => d.k); }
    function 하는날(plan, item, stage, who, saved) {
        const mine = 나오는날(plan, who);
        if (mine.length === 1) return mine[0];
        const v = (saved || 하는날모음())[item + '|' + stage];
        if (v && mine.indexOf(v) >= 0) return v;
        // 이 폰에 없으면 서버 순서 번호에 담긴 날 (다른 폰에서 정한 것, 1001 → 1일차)
        try {
            const t = (currentDetailData && currentDetailData.tasks || []).find(x => x.fields.시공품목 === item);
            const pr = t ? Number(stage === '밑작업' ? t.fields.작업우선순위 : t.fields.시공우선순위) : 0;
            const d = pr >= 1000 ? 날목록(plan)[Math.floor(pr / 1000) - 1] : null;
            if (d && mine.indexOf(d.k) >= 0) return d.k;
        } catch (e) { /* 날짜 미정 */ }
        return '';   // '' = 날짜 미정
    }
    function 날글(plan, k) {
        const days = 날목록(plan), i = days.findIndex(d => d.k === k);
        if (i < 0) return '';
        const m = String(days[i].date).match(/^(\d{4})-(\d{2})-(\d{2})$/);
        const w = m ? '일월화수목금토'[new Date(+m[1], +m[2] - 1, +m[3]).getDay()] : '';
        return (i + 1) + '일차' + (m ? ' ' + (+m[2]) + '/' + (+m[3]) + '(' + w + ')' : '');
    }
    // 품목·단계마다 { item, stage, who, won, day } — 저장 전 변경(zonePendingChanges)까지. extra = [품목, 단계, 이름, 날?] 하나를 바꿔 본다
    function 일감항목(plan, extra) {
        const once = new Set(plan.o || []), out = [], saved = 하는날모음();
        const names = new Set((currentDetailData.tasks || []).map(t => t.fields.시공품목));
        zonePendingChanges.forEach((_, n) => names.add(n));
        if (extra) names.add(extra[0]);
        names.forEach(item => {
            if (!getEffectiveActive(item)) return;
            const won = Number((plan.v || {})[item]) || 0;
            if (!won) return;
            const f = ((currentDetailData.tasks || []).find(t => t.fields.시공품목 === item) || {}).fields || {};
            const pend = zonePendingChanges.get(item) || {};
            const push = (stage, v) => {
                const ex = extra && extra[0] === item && extra[1] === stage;
                const w = ex ? extra[2] : pend[stage] !== undefined ? pend[stage] : (f[stage + '기사'] || '');
                if (!w || !(v > 0)) return;
                let day = 하는날(plan, item, stage, w, saved);
                if (ex && extra[3] && 나오는날(plan, w).indexOf(extra[3]) >= 0) day = extra[3];
                out.push({ item, stage, who: w, won: v, day });
            };
            if (once.has(item)) { push('시공', won); return; }
            push('밑작업', won * 밑몫());
            push('시공', won * (1 - 밑몫()));
        });
        return out;
    }
    // 기사별 { 이름: { value 원, goal 원, pay, days, undated } }. day 를 주면 그날 몫만 (기준도 하루치)
    function 기사일감(extra, day) {
        const plan = 일감계획(activeProjectCode);
        if (!plan || plan.loading || !currentDetailData) return null;
        const days = 날목록(plan);
        if (day && !days.some(d => d.k === day)) day = '';
        const entries = 일감항목(plan, extra), by = {}, undated = {};
        entries.forEach(e => {
            if (!day || e.day === day) by[e.who] = (by[e.who] || 0) + e.won;
            if (!e.day && 나오는날(plan, e.who).length > 1 && (!day || 나오는날(plan, e.who).indexOf(day) >= 0)) undated[e.who] = (undated[e.who] || 0) + e.won;
        });
        const rate = Number(plan.r) >= 0 ? Number(plan.r) : 50;
        const out = {};
        // 👑 사장님(김정헌) (11/13 B안): 가상 일당(설정 › 팀원 일당, 없으면 20만)으로 기준선·경고는 다른 기사와 같게.
        // 이득 계산에는 비용으로 넣지 않는다 (💰 줄의 기사 페이에서 빠짐)
        const isOwner = (n) => window.Share && window.Share.isOwnerName ? window.Share.isOwnerName(n) : n === '김정헌';
        const pool = day ? Object.keys(by).concat((days.find(d => d.k === day) || { s: [] }).s) : Object.keys(Object.assign({}, plan.p || {}, by));
        new Set(pool).forEach(n => {
            const pd = (plan.p || {})[n] || [0, 1], owner = isOwner(n), pay = owner ? (pd[0] || 20) : (pd[0] || 0);
            const nd = day ? 1 : (pd[1] || 1);
            out[n] = { value: by[n] || 0, pay, days: nd, goal: pay * 10000 * nd * (1 + rate / 100), owner, undated: undated[n] || 0 };
        });
        return { rate, by: out, plan, entries, day };
    }
    /* 📋 견적 품목 짝 고르기 (11/14 사장님: 견적은 현관문인데 현관방화문으로 감 — 애매할 땐 직접 고르게).
       이 견적서에만 적용 (다른 현장은 그대로) — 이 폰에 견적코드별로 기억 (quoteItemPick) */
    const PICK_KEY = 'quoteItemPick';
    function 견적짝선택(code) { try { return (JSON.parse(localStorage.getItem(PICK_KEY) || '{}'))[code] || {}; } catch (e) { return {}; } }
    function 견적짝선택저장(code, key, name) {
        try {
            const all = JSON.parse(localStorage.getItem(PICK_KEY) || '{}');
            const m = all[code] = all[code] || {};
            if (name) m[key] = name; else delete m[key];
            if (!Object.keys(m).length) delete all[code];
            localStorage.setItem(PICK_KEY, JSON.stringify(all));
            return true;
        } catch (e) { return false; }
    }
    let 견적짝줄 = [];
    window.pickQuotePair = function (i, name) {
        const x = 견적짝줄[i], plan = 일감계획(activeProjectCode);
        if (!x || !plan || !plan.code) return;
        if (!견적짝선택저장(plan.code, x.key, name)) { showToast('이 폰에 저장하지 못했어요', 'danger'); return; }
        if (name && !getEffectiveActive(name)) {
            setZonePending(name, 'active', true, (currentDetailData.activeItems || []).includes(name));
            updateZoneSaveToolbar();
            showToast('📋 ' + x.견적품목 + ' → ' + name + ' · 품목을 켰어요 — [저장]을 눌러 주세요');
        } else showToast(name ? '📋 ' + x.견적품목 + ' → ' + name + ' (이 견적서만)' : '📋 ' + x.견적품목 + ' — 자동 짝으로 되돌렸어요');
        renderZoneAssignBoard();
    };
    let 기억짝 = [];   // 그린 기억한 짝 키 (지우기 버튼이 순번으로 가리킨다)
    window.dropQuoteMatch = function (i) {
        const k = 기억짝[i], QL = window.QuoteLink;
        if (!k || !QL || !QL.짝기억저장) return;
        const z = k.split('|'), to = (QL.짝기억목록() || {})[k] || '';
        if (!confirm('🔗 ' + z[0] + ' · ' + z[1] + ' → ' + to + '\n\n이 짝을 지울까요? (켜 둔 품목은 그대로예요 — 필요 없으면 품목에서 꺼 주세요)')) return;
        QL.짝기억저장(z[0], z[1], '');
        showToast('짝을 지웠어요 — ' + z[1] + ' 은(는) 다시 짝 없는 품목으로 나와요');
        renderZoneAssignBoard();
    };
    let 일감짝 = [];   // 그린 짝 없는 견적 품목 (고르기 상자가 순번으로 가리킨다)
    window.pickQuoteMatch = function (i, name) {
        const x = 일감짝[i], QL = window.QuoteLink;
        if (!x || !name || !QL || !QL.짝기억저장) return;
        if (!QL.짝기억저장(x.구역, x.견적품목, name)) { showToast('이 폰에 저장하지 못했어요', 'danger'); return; }
        // 이 현장에서 꺼져 있는 품목이면 켠다 (저장을 눌러야 서버에) — 켜져야 기사 배정·일감에 들어간다
        if (!getEffectiveActive(name)) {
            setZonePending(name, 'active', true, (currentDetailData.activeItems || []).includes(name));
            updateZoneSaveToolbar();
            showToast('🔗 ' + x.견적품목 + ' → ' + name + ' 짝 기억 · 품목을 켰어요 — [저장]을 눌러 주세요');
        } else showToast('🔗 ' + x.견적품목 + ' → ' + name + ' 짝을 기억했어요');
        renderZoneAssignBoard();
    };
    // 📂 기사별 일감·이익 접기 (12/5) — all: 기사별 일감 전체, bud: 인건비·이익. 이익은 처음에 접어 둔다
    function 일감접힘() {
        let v = {};
        try { v = JSON.parse(localStorage.getItem('llbFold') || '{}') || {}; } catch (e) { v = {}; }
        return { all: !!v.all, bud: v.bud === undefined ? true : !!v.bud };
    }
    window.toggleLaborFold = function (which) {
        const v = 일감접힘(); v[which] = !v[which];
        try { localStorage.setItem('llbFold', JSON.stringify(v)); } catch (e) { /* 저장 못 해도 이번엔 바꾼다 */ }
        일감막대그리기();
    };
    window.setLaborDay = function (i) {
        const days = 날목록(일감계획(activeProjectCode));
        일감날 = i === '' || i == null ? '' : ((days[i] || {}).k || '');
        renderZoneAssignBoard();
    };
    window.setWorkDay = function (idx, di) {
        const e = 일감칩[idx], days = 날목록(일감계획(activeProjectCode));
        if (!e || !days[di]) return;
        하는날저장(e.item, e.stage, days[di].k);
        renderZoneAssignBoard();
        try { renderBoardAssignments(); } catch (er) { /* 배정표는 다음에 — 그리면서 기사 앱에 날을 보낸다 */ }
    };
    const 만 = (won) => Math.round(won / 1000) / 10 + '만';
    /* 밑작업 몫 (2026-11-13 사장님: 현장 상태에 따라 밑작업이 더 걸린다) — 현장마다, 품목 배정 화면에서 −＋ 5% 씩. 기본 ⅓ (33%).
       이 기기에 현장별로 기억한다 (filmAdminBaseShare) */
    const BASE_SHARE_KEY = 'filmAdminBaseShare', BASE_DEFAULT = 33;
    function 밑작업비율(projectCode) {
        try { const v = (JSON.parse(localStorage.getItem(BASE_SHARE_KEY) || '{}'))[projectCode]; return v >= 5 && v <= 95 ? v : BASE_DEFAULT; } catch (e) { return BASE_DEFAULT; }
    }
    function 밑작업비율저장(projectCode, v) {
        try {
            const all = JSON.parse(localStorage.getItem(BASE_SHARE_KEY) || '{}');
            if (v === BASE_DEFAULT) delete all[projectCode]; else all[projectCode] = Math.max(5, Math.min(95, v));
            localStorage.setItem(BASE_SHARE_KEY, JSON.stringify(all));
        } catch (e) { /* 이번 화면에서만 */ }
    }
    // 33 → ⅓ 그대로 (33.3%), 나머지는 % 그대로
    const 밑몫 = () => { const v = 밑작업비율(activeProjectCode); return v === BASE_DEFAULT ? 1 / 3 : v / 100; };
    window.changeBaseShare = function (d) {
        const cur = 밑작업비율(activeProjectCode);
        밑작업비율저장(activeProjectCode, d === 0 ? BASE_DEFAULT : Math.max(5, Math.min(95, (cur === BASE_DEFAULT && d > 0 ? 35 : cur === BASE_DEFAULT ? 30 : cur + d))));
        renderZoneAssignBoard();
    };
    // 일감이 안 나올 때 이유 (11/14 사장님: 말없이 사라져서 몰랐다)
    function 일감없는이유(projectCode) {
        if (!window.Share || !window.QuoteLink) return '일감 계산 파일을 못 읽었어요 — 🔄 새로고침해 주세요';
        if (!currentDetailData) return '';
        const link = 일정앱현장(projectCode);
        if (!link) return '이 폰의 일정 앱에 이 현장과 이어진 현장이 없어요 — 일정 앱 현장에서 [현장업무 열기]로 한 번 들어와 주세요';
        const code = link.site.quoteCode || 견적코드읽기(projectCode);
        if (!code) return '일정 앱 현장에 견적서가 연결돼 있지 않아요 — 일정 앱에서 견적서를 이어 주세요';
        const c = 견적값캐시[code];
        if (c && c.err) return '견적서(' + code + ')를 받지 못했어요 — 잠시 뒤 🔄 새로고침해 주세요';
        return '';
    }
    function 일감막대그리기() {
        const bar = document.getElementById('laborLoadBar');
        if (!bar) return;
        try { 일감막대그리기_(bar); } catch (e) {
            console.error(e);
            bar.style.display = ''; bar.className = 'labor-load-bar';
            bar.innerHTML = '<div class="llb-h">🧑‍🔧 기사별 일감</div><div class="llb-empty">⚠ 일감 계산 중 오류: ' + String(e && e.message || e).replace(/</g, '&lt;') + ' — 이 화면을 캡처해 보내 주세요</div>';
        }
    }
    function 일감막대그리기_(bar) {
        const raw = 일감계획(activeProjectCode);
        if (raw && raw.loading) { bar.style.display = ''; bar.className = 'labor-load-bar'; bar.innerHTML = '<div class="llb-h">🧑‍🔧 기사별 일감 <span>견적서 읽는 중…</span></div>'; return; }
        const days = 날목록(raw);
        if (일감날 && !days.some(d => d.k === 일감날)) 일감날 = '';
        const r = 기사일감(null, 일감날);
        if (!r) {
            const why = 일감없는이유(activeProjectCode);
            if (!why) { bar.style.display = 'none'; return; }
            bar.style.display = ''; bar.className = 'labor-load-bar';
            bar.innerHTML = '<div class="llb-h">🧑‍🔧 기사별 일감</div><div class="llb-empty">' + why + '</div>';
            return;
        }
        const k = (1 + r.rate / 100).toFixed(2).replace(/0$/, '').replace(/\.0$/, '');
        const day = r.day;
        const list = Object.keys(r.by).map(n => Object.assign({ name: n }, r.by[n])).filter(w => w.value > 0 || w.pay).sort((a, b) => b.value - a.value);
        const bud = r.plan && r.plan.budget;
        const bv = 밑작업비율(activeProjectCode), bTxt = bv === BASE_DEFAULT ? '⅓' : bv + '%', sTxt = bv === BASE_DEFAULT ? '⅔' : (100 - bv) + '%';
        // 📂 접기 (12/5 사장님: 업무배정할 때 헷갈린다) — 기사별 일감 전체·이익 부분을 따로 접는다. 기기에 기억
        const 접힘 = 일감접힘();
        const LAB0 = { over: '⚠ 많음', low: '여유', nopay: '일당?' }, cnt = {};
        list.forEach(w => { const st = !w.pay ? 'nopay' : w.value > w.goal * 1.05 ? 'over' : w.value < w.goal * 0.85 ? 'low' : 'ok'; cnt[st] = (cnt[st] || 0) + 1; });
        const 요약 = ['over', 'low', 'nopay'].filter(s => cnt[s]).map(s => '<em class="llb-sum ' + s + '">' + LAB0[s] + ' ' + cnt[s] + '명</em>').join('') || (list.length ? '<em class="llb-sum ok">모두 알맞음</em>' : '');
        const 머리 = '<button type="button" class="llb-h llb-fold" onclick="toggleLaborFold(\'all\')"><span class="llb-ht">🧑‍🔧 기사별 일감</span>' + (접힘.all ? 요약 : '') +
            '<i class="llb-tg">' + (접힘.all ? '펼치기 ▾' : '접기 ▴') + '</i></button>';
        if (접힘.all) { bar.style.display = ''; bar.className = 'labor-load-bar folded'; bar.innerHTML = 머리; return; }
        let html = 머리 + '<div class="llb-basis">' + (day ? '그날 기준 = 그날 페이 × ' + k : '기준 = 페이 × 날수 × ' + k) + ' (이득 ' + r.rate + '%)</div>' +
            (days.length > 1 ? '<div class="llb-days"><button type="button" class="' + (day ? '' : 'on') + '" onclick="setLaborDay(\'\')">전체<small>' + days.length + '일</small></button>' +
                days.map((d, i) => { const t = 날글(raw, d.k).split(' '); return '<button type="button" class="' + (day === d.k ? 'on' : '') + '" onclick="setLaborDay(' + i + ')">' + t[0] + '<small>' + (t[1] || d.s.length + '명') + '</small></button>'; }).join('') + '</div>' : '') +
            '<div class="llb-share"><span>밑작업 몫</span><button type="button" onclick="changeBaseShare(-5)">−</button><b>' + bTxt + '</b><button type="button" onclick="changeBaseShare(5)">＋</button>' +
            '<span class="llb-share-s">시공 ' + sTxt + '</span>' + (bv !== BASE_DEFAULT ? '<button type="button" class="llb-reset" onclick="changeBaseShare(0)">기본(⅓)</button>' : '<em>상태가 나쁘면 밑작업을 올리세요</em>') + '</div>';
        if (bud) {
            // 💰 인건비 → 👷 기사 페이 → ✅ 실제 이득 → 🙋 내 근로소득 → 🏆 총이익 (11/14 사장님 2번 — 일정 앱 💰 카드와 같은 계산 Share.laborPlan)
            const over = bud.left < 0, m = (v) => Math.round(v * 10) / 10 + '만', k2 = (1 + (bud.rate || 50) / 100).toFixed(2).replace(/0$/, '').replace(/\.0$/, '');
            const row = (cls, label, val, sub) => '<div class="llb-br ' + cls + '"><span>' + label + '</span><b>' + val + '</b>' + (sub ? '<small>' + sub + '</small>' : '') + '</div>';
            const 이익머리 = '<button type="button" class="llb-budh" onclick="toggleLaborFold(\'bud\')"><span>💰 인건비 · 이익</span>' +
                (over ? '<em class="llb-sum over">⚠ 페이 예산 ' + m(-bud.left) + ' 넘음</em>' : '') + '<i class="llb-tg">' + (접힘.bud ? '펼치기 ▾' : '접기 ▴') + '</i></button>';
            if (접힘.bud) html += 이익머리;
            else html += 이익머리 + '<div class="llb-bud' + (over ? ' over' : '') + '">' +
                row('', '💰 인건비', m(bud.labor), bud.quote > bud.labor ? '견적 ' + m(bud.quote) + ' − 자재 ' + m(bud.material) : '') +
                row(over ? 'bad' : '', '👷 기사 페이', m(bud.paid), '예산 ' + m(bud.budget) + ' (인건비 ÷' + k2 + ') · ' + (over ? m(-bud.left) + ' 넘음' : m(bud.left) + ' 여유')) +
                row(bud.net < 0 ? 'bad' : 'gain', '✅ 실제 이득', m(bud.net), '인건비 − 기사 페이' + (bud.own ? ' − 내 근로소득' : '') + (bud.adj < 0 ? ' − 할인 ' + m(-bud.adj) : bud.adj > 0 ? ' + 조정 ' + m(bud.adj) : '')) +
                row(bud.own ? 'own' : 'none', '🙋 내 근로소득', bud.own ? m(bud.own) : '✗', bud.own ? '김정헌 ' + bud.ownDays + '일 × ' + m(bud.ownPay) : '사장님이 일하지 않음') +
                row('total', '🏆 총이익', m(bud.total), bud.own ? '실제 이득 + 내 근로소득' : '') + '</div>';
        }
        if (!list.length) html += '<div class="llb-empty">일정 앱에서 이 현장 날마다 인원을 넣으면 기사마다 기준이 나와요</div>';
        const LAB = { over: '⚠ 많음', ok: '적당', low: '여유', nopay: '일당?' };
        // 기사마다 맡은 품목 (저장 전 변경까지) — 그날 탭이면 그날 것 + 날짜 안 정한 것
        const plan = r.plan || {};
        const items = {};
        일감칩 = [];
        r.entries.forEach(e => {
            if (day && e.day !== day && !(!e.day && 나오는날(plan, e.who).indexOf(day) >= 0)) return;
            (items[e.who] = items[e.who] || []).push(e);
        });
        const chips = (e) => {
            const mine = 나오는날(plan, e.who);
            if (mine.length < 2) return '';
            const idx = 일감칩.push(e) - 1;
            return '<span class="llb-dcs">' + mine.map(k2 => { const di = days.findIndex(d => d.k === k2); return '<button type="button" class="llb-dc' + (e.day === k2 ? ' on' : '') + '" onclick="setWorkDay(' + idx + ',' + di + ')">' + 날글(plan, k2).split(' ')[0] + '</button>'; }).join('') + '</span>';
        };
        html += list.map(w => {
            const st = !w.pay ? 'nopay' : w.value > w.goal * 1.05 ? 'over' : w.value < w.goal * 0.85 ? 'low' : 'ok';
            const max = Math.max(w.goal * 1.35, w.value * 1.05, 1);
            const d = w.value - w.goal;
            const note = !w.pay ? '일정 앱 › 설정 › 팀원에서 일당을 넣어 주세요' : st === 'over' ? 만(d) + ' 넘음' : st === 'low' ? 만(-d) + ' 더 줄 수 있음' : '알맞음';
            const mine = items[w.name] || [];
            const its = mine.map(x => '<div class="llb-it' + (!x.day && 나오는날(plan, x.who).length > 1 ? ' und' : '') + '"><span>' + x.item + ' ' + x.stage + '</span>' + chips(x) + '<em>' + 만(x.won) + '</em></div>').join('');
            const payTxt = w.owner ? '가상 일당 ' + w.pay + '만' + (day ? ' · 이날' : w.days > 1 ? ' × ' + w.days + '일' : '') + ' · 비용 아님'
                : w.pay ? '페이 ' + w.pay + '만' + (day ? ' · 이날' : w.days > 1 ? ' × ' + w.days + '일' : '') : '';
            return '<div class="llb-card ' + st + (w.owner ? ' owner' : '') + '"><div class="llb-top"><b>' + (w.owner ? '👑 ' : '') + w.name + '</b><span class="llb-pay">' + payTxt + '</span><span class="llb-st ' + st + '">' + LAB[st] + '</span></div>' +
                '<div class="llb-g"><i style="width:' + (w.value / max * 100) + '%"></i>' + (w.pay ? '<em style="left:' + (w.goal / max * 100) + '%"></em>' : '') + '</div>' +
                '<div class="llb-num">' + (day ? '이날 맡은 일 ' : '맡은 일 ') + '<b>' + 만(w.value) + '</b>' + (w.pay ? ' / 기준 ' + 만(w.goal) : '') + ' · ' + note + '</div>' +
                (w.undated ? '<div class="llb-und">📅 날짜 안 정한 일 ' + 만(w.undated) + ' — 아래 품목에서 하는 날을 골라 주세요</div>' : '') +
                (its ? '<details class="llb-its"' + (w.undated ? ' open' : '') + '><summary>' + (day ? '이날 ' : '') + '맡은 품목 ' + mine.length + '개</summary>' + its + '</details>' : '') + '</div>';
        }).join('');
        if (day && !list.length) html += '<div class="llb-empty">이날 나오는 사람이 없어요</div>';
        // 📋 견적 품목 → 현장업무 품목 (11/14) — 줄마다 고를 수 있다. 이름이 다르게 간 줄은 '확인' 표시
        if (plan.pairs && plan.pairs.length) {
            const escP = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
            const allM = [...new Set((currentDetailData.masterItems || []).map(m => m && m.품목명).filter(Boolean))];
            const 붙임 = (t) => String(t || '').split(' (')[0].replace(/\s+/g, '');
            견적짝줄 = plan.pairs;
            // 규칙으로 정해진 이름 바꿈(방문 → 방1문+틀 등)은 확인 안 함. 그 밖에 품목 이름이 견적 이름을 품지 않으면 '확인'
            const 아는규칙 = /^(방문|문짝|문틀|화장실문|화장실문짝|붙박이장.*|수납장.*|등박스|화장대|거실베란다통로문|베란다중문|아치|아트월|가벽|신발장(틀|문짝)|싱크대.*|냉장고장.*|세탁실문|실외기실문|중문.*|몰딩|크라운몰딩|걸레받이|샤시[12])$/;
            const 다름 = (x) => x.방식 === 'rule' && x.현장품목들.length === 1 && !아는규칙.test(붙임(x.견적품목)) && x.현장품목들[0].indexOf(붙임(x.견적품목)) < 0;
            const odd = plan.pairs.filter(다름).length;
            const rows = plan.pairs.map((x, i) => {
                const z = 견적_앞머리(x.구역), cur = x.현장품목들.join(', ');
                const tag = x.방식 === 'pick' ? '<span class="llb-pt pick">고름</span>' : x.방식 === 'alias' ? '<span class="llb-pt">기억</span>' : 다름(x) ? '<span class="llb-pt odd">확인</span>' : '';
                const sel = x.현장품목들.length > 1 ? '<div class="llb-pv">' + escP(cur) + ' <em>(나눠서)</em></div>'
                    : '<select onchange="pickQuotePair(' + i + ', this.value)">' + (x.방식 === 'pick' ? '<option value="">↩ 자동 짝으로</option>' : '') +
                      allM.slice().sort((a, b) => ((b.indexOf(z) === 0) - (a.indexOf(z) === 0)) || a.localeCompare(b, 'ko'))
                        .map(n => '<option value="' + escP(n) + '"' + (n === cur ? ' selected' : '') + '>' + escP(n) + '</option>').join('') + '</select>';
                return '<div class="llb-pr' + (다름(x) ? ' odd' : '') + '"><div class="llb-pn">' + escP(x.구역 + ' · ' + x.견적품목) + ' <b>' + 만(x.원) + '</b>' + tag + '</div>' + sel + '</div>';
            }).join('');
            html += '<details class="llb-pairs"' + (odd ? ' open' : '') + '><summary>📋 견적 품목 짝 ' + plan.pairs.length + '개' + (odd ? ' — <b>이름이 다른 짝 ' + odd + '개 확인</b>' : ' — 맞는지 보기') + '</summary>' +
                '<div class="llb-pairs-d">견적서 품목이 어느 현장업무 품목으로 갔는지예요. 바꾸면 이 견적서에만 적용돼요.</div>' + rows + '</details>';
        }
        // 🔗 기억한 짝 (11/14 사장님: 잘못 고른 짝 지우기) — 이 견적서에 쓰인 것 먼저, 나머지는 접어서
        const QLa = window.QuoteLink;
        const allA = QLa && QLa.짝기억목록 ? QLa.짝기억목록() : {};
        const keysA = Object.keys(allA);
        if (keysA.length) {
            const escB = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
            const usedA = (plan && plan.used) || {};
            기억짝 = keysA.slice().sort((a, b) => ((b in usedA) - (a in usedA)) || a.localeCompare(b, 'ko'));
            const row = (k) => { const i = 기억짝.indexOf(k), z = k.split('|'); return '<div class="llb-ar"><span>' + escB(z[0] + ' · ' + z[1]) + ' → <b>' + escB(allA[k]) + '</b></span><button type="button" onclick="dropQuoteMatch(' + i + ')">지우기</button></div>'; };
            const here = 기억짝.filter(k => k in usedA), other = 기억짝.filter(k => !(k in usedA));
            html += '<div class="llb-alias"><div class="llb-alias-h">🔗 기억한 짝' + (here.length ? ' — 이 견적서에 ' + here.length + '개 씀' : '') + '</div>' + here.map(row).join('') +
                (other.length ? '<details><summary>다른 현장 짝 ' + other.length + '개</summary>' + other.map(row).join('') + '</details>' : '') + '</div>';
        }
        // 🔗 짝 없는 견적 품목 (11/13 사장님: 금액이 견적서와 맞아야 배정할 때 참고) — 현장업무 품목을 고르면 기억하고 그 품목을 켠다
        if (plan.miss && plan.miss.length) {
            const escA = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
            const masters = [...new Set((currentDetailData.masterItems || []).map(m => m && m.품목명).filter(Boolean))];
            일감짝 = plan.miss;
            const missWon = plan.miss.reduce((a, x) => a + (x.원 || 0), 0);
            html += '<div class="llb-miss"><div class="llb-miss-h">🔗 견적서에 있는데 현장업무 품목과 짝이 없어 빠진 일 <b>' + 만(missWon) + '</b><br><span>현장업무 품목을 골라 주면 기억해요 (다음 현장부터 자동)</span></div>' +
                plan.miss.map((x, i) => {
                    const z = 견적_앞머리(x.구역);
                    const opts = masters.slice().sort((a, b) => ((b.indexOf(z) === 0) - (a.indexOf(z) === 0)) || a.localeCompare(b, 'ko'));
                    return '<div class="llb-mr"><div class="llb-mr-n">' + escA(x.구역 + ' · ' + x.견적품목) + ' <em>' + 만(x.원 || 0) + '</em></div>' +
                        '<select onchange="pickQuoteMatch(' + i + ', this.value)"><option value="">현장업무 품목 고르기…</option>' +
                        opts.map(n => '<option value="' + escA(n) + '">' + escA(n) + (n.indexOf(z) === 0 ? '' : '') + '</option>').join('') + '</select></div>';
                }).join('') + '</div>';
        }
        bar.style.display = '';
        bar.className = 'labor-load-bar';
        bar.innerHTML = html;
    }
    // 배정하려는 기사가 기준을 넘으면 묻는다 — 여유 있는 사람을 같이 알려 준다. true = 그대로 배정
    function 일감경고통과(itemName, stage, who) {
        if (!who) return true;
        // 👑 사장님은 본인 판단으로 일을 가져가므로 묻지 않는다 (11/14)
        if (window.Share && window.Share.isOwnerName ? window.Share.isOwnerName(who) : who === '김정헌') return true;
        const plan = 일감계획(activeProjectCode);
        if (!plan || plan.loading) return true;
        // 이 일을 하는 날: 날 탭을 열었고 그 사람이 그날 나오면 그날, 아니면 정해진 날(하루만 나오면 그날), 미정이면 전체로 본다
        const day = 일감날 && 나오는날(plan, who).indexOf(일감날) >= 0 ? 일감날 : 하는날(plan, itemName, stage, who);
        const r = 기사일감([itemName, stage, who, day], day);
        if (!r) return true;
        const w = r.by[who];
        if (!w || !w.pay || w.value <= w.goal * 1.05) return true;
        const before = (기사일감(null, day) || { by: {} }).by[who] || { value: 0 };
        if (before.value > w.goal * 1.05 && w.value <= before.value) return true;   // 이미 넘은 상태에서 줄이는 쪽은 묻지 않는다
        const room = Object.keys(r.by).filter(n => n !== who && r.by[n].pay).map(n => ({ n, left: r.by[n].goal - r.by[n].value }))
            .filter(x => x.left > 0).sort((a, b) => b.left - a.left)[0];
        const dl = day ? 날글(plan, day) + ' ' : '';
        return confirm('⚠ ' + dl + who + '님 일이 많아요\n\n' + itemName + ' ' + stage + '을(를) 더하면 ' + 만(w.value) + ' — 기준 ' + 만(w.goal) +
            '(페이 ' + w.pay + '만' + (w.days > 1 ? ' × ' + w.days + '일' : '') + ' × ' + (1 + r.rate / 100) + ')보다 ' + 만(w.value - w.goal) + ' 많아요.' +
            (room ? '\n' + (day ? '이날 ' : '') + room.n + '님은 ' + 만(room.left) + ' 더 받을 수 있어요.' : '') + '\n\n그래도 배정할까요?');
    }
    function 갱신_견적버튼() {
        const btn = document.getElementById('quoteViewBtn');
        if (!btn) return;
        const code = 견적코드읽기(activeProjectCode);
        btn.textContent = code ? (정산코드인가(code) ? '📄 정산견적 보기' : '📄 방문견적 보기') : '📄 방문견적 연결';
        btn.title = code ? 견적짧은주소(code) + ' · 길게 누르면 다른 견적서로 바꿉니다' : '견적코드나 /q/·/s/ 주소를 넣어 이 현장과 잇습니다';
        btn.classList.remove('newer');
        const tip = document.getElementById('quoteNewerTip');
        if (tip) tip.hidden = true;
        // 다음 차례에 (초기화 중에 불려도 아래쪽 목록·캐시가 준비된 뒤에 돈다)
        const 지금현장 = activeProjectCode;
        setTimeout(() => 최신견적확인(지금현장), 0);
    }
    /* ❗ 더 최근 견적서 (2026-11-16 사장님) — 이 현장의 정산 견적서 + 이 현장(일정 앱)으로 발행한 방문견적 중
       이어 둔 것보다 늦게 발행한 게 있으면 버튼에 ❗. 아직 안 이었는데 이 현장 견적서가 있어도 ❗ */
    var 정산목록캐시 = {};   // 현장 → { 시각, list } — var: 버튼 갱신이 초기화 중에도 불린다
    function 정산목록받기(projectCode) {
        const c = 정산목록캐시[projectCode];
        if (c && Date.now() - c.시각 < 2 * 60 * 1000) return Promise.resolve(c.list);
        return fetchWithTimeout(`${SETTLE_HISTORY_URL}?site=${encodeURIComponent(projectCode)}`)
            .then((res) => { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
            .then((j) => {
                // 현장명은 목록 머리에 한 번 온다 — 줄마다 붙여 '현장명 정산견적서' 로 보인다 (2026-11-16)
                const 현장명 = String((j && j.현장명) || '').trim();
                const list = ((j && j.정산) || []).filter((p) => p && p.코드).map((p) => Object.assign({}, p, { 견적코드: 's:' + p.코드, 현장명: 현장명 }))
                    .sort((a, b) => String(b.발행일시 || '').localeCompare(String(a.발행일시 || '')));
                정산목록캐시[projectCode] = { 시각: Date.now(), list: list };
                return list;
            });
    }
    // 이 현장 견적서 후보: 정산 견적서 전부 + 방문견적 중 이 현장(일정 앱 현장)으로 발행한 것. 못 받은 쪽은 빈 목록
    function 이현장견적들(projectCode) {
        const info = 이어진현장();
        const 정산 = 정산목록받기(projectCode).catch(() => []);
        const 방문 = (info && info.key ? 발행목록받기() : Promise.resolve([])).catch(() => []);
        return Promise.all([정산, 방문]).then(([s, q]) => ({
            정산: s,
            방문: q,
            이현장방문: info ? q.filter((p) => p.현장관리_현장ID && info.site && p.현장관리_현장ID === info.site.id) : [],
        }));
    }
    function 최신견적확인(projectCode) {
        if (!projectCode) return;
        이현장견적들(projectCode).then((r) => {
            if (projectCode !== activeProjectCode) return;   // 그사이 다른 현장으로 갔다
            const btn = document.getElementById('quoteViewBtn');
            if (!btn) return;
            const 후보 = r.정산.concat(r.이현장방문).filter((p) => p.발행일시)
                .sort((a, b) => String(b.발행일시).localeCompare(String(a.발행일시)));
            const 최신 = 후보[0];
            let code = 견적코드읽기(projectCode);
            // 📄 정산 견적서 자동 잇기 (11/17 사장님: 발행하면 기본으로 걸리게) — 가장 최근 것이 정산 견적서이고
            // 아직 한 번도 자동으로 잇지 않은 코드면 바로 잇는다. 사장님이 다른 견적서로 바꾼 뒤엔 같은 코드를 다시 끌어오지 않는다
            if (최신 && 정산코드인가(최신.견적코드) && 최신.견적코드 !== code) {
                let auto = {};
                try { auto = JSON.parse(localStorage.getItem('filmAdminAutoSettle') || '{}') || {}; } catch (e) { auto = {}; }
                if (auto[projectCode] !== 최신.견적코드) {
                    auto[projectCode] = 최신.견적코드;
                    try { localStorage.setItem('filmAdminAutoSettle', JSON.stringify(auto)); } catch (e) { /* 이번만 */ }
                    견적코드저장(projectCode, 최신.견적코드);
                    code = 최신.견적코드;
                    showToast('📄 새 정산 견적서를 이 현장에 이었습니다');
                }
            }
            let 말 = '';
            if (최신 && 최신.견적코드 !== code) {
                if (!code) 말 = '이 현장에 발행한 견적서가 있어요 — 눌러서 이으세요';
                else {
                    const 이은 = r.정산.concat(r.방문).find((p) => p.견적코드 === code);
                    if (이은 && 이은.발행일시 && String(최신.발행일시) > String(이은.발행일시)) {
                        const d = new Date(최신.발행일시);
                        말 = (isNaN(d) ? '' : `${d.getMonth() + 1}/${d.getDate()} 에 `) + '발행한 새 ' + (정산코드인가(최신.견적코드) ? '정산 견적서' : '방문견적서') + '가 있어요 — 눌러서 바꾸세요';
                    }
                }
            }
            btn.classList.toggle('newer', !!말);
            let bang = btn.querySelector('.q-bang');
            if (말 && !bang) { bang = document.createElement('span'); bang.className = 'q-bang'; bang.textContent = '!'; btn.appendChild(bang); }
            if (!말 && bang) bang.remove();
            let tip = document.getElementById('quoteNewerTip');
            if (!tip) {
                tip = document.createElement('div'); tip.id = 'quoteNewerTip'; tip.className = 'quote-newer-tip'; tip.hidden = true;
                btn.parentNode.insertBefore(tip, btn.nextSibling);
            }
            tip.textContent = 말 ? '❗ ' + 말 : '';
            tip.hidden = !말;
        }).catch(() => { /* ❗ 는 못 띄워도 버튼은 그대로 */ });
    }
    function 견적물어보기(바꾸기) {
        const 이전 = 견적코드읽기(activeProjectCode);
        const v = prompt(바꾸기 ? '이 현장의 방문견적 코드(또는 /q/… 주소)를 다시 넣어 주세요.\n비우고 확인하면 연결이 끊깁니다.'
            : '이 현장의 방문견적 코드(또는 /q/… 주소)를 넣어 주세요.\n일정 앱에서 [현장업무 열기] 로 들어오면 자동으로 들어옵니다.', 이전);
        if (v === null) return '';
        const code = 견적코드뽑기(v);
        if (!code && String(v).trim()) { showToast('견적코드를 알아보지 못했습니다.'); return ''; }
        견적코드저장(activeProjectCode, code);
        showToast(code ? '방문견적서를 이 현장에 이었습니다.' : '방문견적 연결을 끊었습니다.');
        return code;
    }
    /* 견적 목록 고르기 (2026-10-18)
       일정 앱(현장관리)과 같은 주소(jayunsu22.github.io)라 그 앱이 저장해 둔 백업키를 그대로 읽어
       발행 견적 목록을 받아 온다. 이 현장이 일정 앱 현장과 이어져 있으면 그 거래처 것을 맨 위로 올린다.
       정산견적은 다른 표(settle-*)에 있어 여기 목록에 섞이지 않지만, 혹시 섞여 와도 걸러 낸다. */
    const BOX_RESTORE_URL = `${n8nBase}/webhook/pro-box-restore`;
    let 발행목록캐시 = null;   // { 시각, list }
    function 일정앱자료() {
        try {
            const j = JSON.parse(localStorage.getItem('sitenote.v1') || 'null');
            if (!j || typeof j !== 'object') return null;
            return { sites: j.sites || [], clients: j.clients || [], key: (j.settings && j.settings.backupKey) || '' };
        } catch (e) { return null; }
    }
    // 이 현장업무와 이어진 일정 앱 현장 → 그 거래처 (목록을 거래처로 추리는 데 쓴다)
    function 이어진현장() {
        const d = 일정앱자료();
        if (!d) return null;
        const site = d.sites.find((x) => x && x.adminId === activeProjectCode);
        if (!site) return null;
        const client = d.clients.find((c) => c && c.id === site.clientId);
        return { site: site, clientId: site.clientId || '', clientName: (client && client.name) || '', key: d.key };
    }
    function 정산견적인가(p) {
        const t = String((p && (p.종류 || p.구분 || p.유형)) || '');
        return t.indexOf('정산') >= 0;
    }
    function 발행목록받기() {
        if (발행목록캐시 && Date.now() - 발행목록캐시.시각 < 2 * 60 * 1000) return Promise.resolve(발행목록캐시.list);
        const info = 이어진현장();
        const key = (info && info.key) || '';
        if (!key) return Promise.reject(new Error('일정 앱 백업키를 찾지 못했습니다'));
        return fetchWithTimeout(`${BOX_RESTORE_URL}?key=${encodeURIComponent(key)}`)
            .then((res) => { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
            .then((j) => {
                const list = ((j && j.published) || []).filter((p) => p && p.견적코드 && !정산견적인가(p));
                발행목록캐시 = { 시각: Date.now(), list: list };
                return list;
            });
    }
    /* ---------- 견적서대로 시공품목 켜기 (2026-10-18) ----------
       견적은 '구역 × 품목'(방1 / 방문), 여기는 품목명 하나(방1문+틀)라 이름 규칙으로 짝을 짓는다.
       같은 규칙이 견적앱(songil/quote_to_site.js)·일정앱(sitenote/quote_link.js)에도 있다 —
       한쪽을 고치면 세 곳을 같이 고친다. 없는 품목은 새로 만들지 않고 '짝없음' 으로 알린다. */
    const QUOTE_API_URL = `${n8nBase}/webhook/pro-quote`;
    const 몰딩류 = ['몰딩', '크라운몰딩', '걸레받이'];
    function 견적_앞머리(구역) {
        if (구역 === '세탁실') return '거실세탁실';
        if (구역 === '실외기실') return '거실실외기실';
        return 구역;
    }
    function 견적_기본이름(품목명) { return String(품목명 || '').split(' (')[0].trim(); }
    function 견적_몰딩구역(방수) {
        const n = Math.max(1, Math.min(5, parseInt(방수, 10) || 3));
        const out = ['거실', '주방', '현관', '방1'];
        for (let i = 2; i <= n; i++) out.push('방' + i);
        return out;
    }
    function 견적_후보(구역, 품목명, 방수) {
        const 이름 = 견적_기본이름(품목명);
        const P = 견적_앞머리(구역);
        // 🔗 짝 기억 (11/13) — 배정 화면에서 골라 둔 짝 (sitenote quote_link.js 와 같은 저장소)
        const 기억 = window.QuoteLink && window.QuoteLink.짝기억찾기 ? window.QuoteLink.짝기억찾기(구역, 품목명) : '';
        if (기억) return { 후보: [기억] };
        if (몰딩류.indexOf(이름) >= 0) {
            const 끝 = 이름 === '걸레받이' ? '걸레받이' : '몰딩';
            if (구역 === '전체공통') return { 묶음: 견적_몰딩구역(방수).map((z) => z + 끝) };
            return { 후보: [P + 끝] };
        }
        if (이름 === '방문' || 이름 === '문짝' || 이름 === '문틀') return { 후보: [P + '문+틀', P + '문'] };
        if (이름 === '샤시1' || 이름 === '샤시2') return { 후보: [P + 이름, P + '샤시'] };
        if (/^(붙박이장|수납장)/.test(이름)) return { 후보: [P + '수납장'] };
        if (이름 === '등박스') return { 후보: [P + '등박스'] };
        if (이름 === '화장실문' || 이름 === '화장실 문짝') return { 후보: [P + '화장실문+틀', P + '화장실문'] };
        if (이름 === '화장대') return { 후보: ['화장대'] };
        if (이름 === '거실베란다 통로문' || 이름 === '베란다 중문') return { 후보: ['거실베란다문'] };
        if (이름 === '아치') return { 후보: [P + '아치문틀'] };
        if (이름 === '아트월') return { 후보: ['아트월'] };
        if (이름 === '가벽') return { 후보: 구역 === '거실' ? ['가벽', '거실가벽'] : [P + '가벽'] };
        if (/^신발장(틀|문짝)$/.test(이름)) return { 후보: ['신발장1'] };
        if (/^싱크대/.test(이름)) return { 후보: ['싱크대'] };
        if (/^냉장고장/.test(이름)) return { 후보: ['냉장고장'] };
        if (이름 === '세탁실문') return { 후보: ['거실세탁실문'] };
        if (이름 === '실외기실문') return { 후보: ['거실실외기실문'] };
        if (/^중문/.test(이름) && 구역 === '현관') return { 후보: ['현관중문'] };
        if (이름 === '신발장1' || 이름 === '신발장2' || 이름 === '현관문') return { 후보: [이름] };
        // 정산 견적은 품목명이 이미 현장업무 이름(방1문+틀) — 구역을 또 붙이지 않는다 (11/13)
        const 붙인 = 이름.replace(/\s+/g, '');
        return { 후보: P && 붙인.indexOf(P) === 0 ? [붙인, P + 붙인] : [P + 붙인] };
    }
    function 견적_방수추정(라인들) {
        let n = 0;
        (라인들 || []).forEach((l) => {
            const m = /^방([1-5])/.exec(String((l && l.구역) || ''));
            if (m) n = Math.max(n, +m[1]);
        });
        return n || 3;
    }
    function 견적_짝짓기(라인들, 현장품목명들) {
        const 있음 = new Set((현장품목명들 || []).filter(Boolean));
        const 방수 = 견적_방수추정(라인들);
        const 짝 = [], 짝없음 = [], 넣은 = new Set(), 없은 = new Set();
        (라인들 || []).forEach((l) => {
            const 구역 = String((l && l.구역) || '').trim();
            const 품목 = String((l && l.품목명) || '').trim();
            if (!구역 || !품목) return;
            const h = 견적_후보(구역, 품목, 방수);
            let 찾은 = [];
            if (h.묶음) 찾은 = h.묶음.filter((n) => 있음.has(n));
            else { const 첫 = h.후보.find((n) => 있음.has(n)); if (첫) 찾은 = [첫]; }
            if (!찾은.length) {
                const k = 구역 + '|' + 품목;
                if (!없은.has(k)) { 없은.add(k); 짝없음.push(구역 + ' ' + 품목); }
                return;
            }
            찾은.forEach((n) => { if (!넣은.has(n)) { 넣은.add(n); 짝.push(n); } });
        });
        return { 짝, 짝없음 };
    }
    /* 견적서를 받아 그대로 품목을 켠다. 이미 켜진 품목은 건드리지 않는다(실수로 꺼지지 않게).
       끝나면 현장 상세를 다시 받아 화면을 맞춘다. */
    async function 견적대로품목켜기(code) {
        if (!activeProjectCode || !code) return null;
        // 정산 견적서는 이 현장 시공품목으로 만든 견적이라 다시 켤 품목이 없다
        if (정산코드인가(code)) return null;
        showToast('견적서를 보고 시공품목을 켜는 중…');
        let 견적;
        try {
            const res = await fetchWithTimeout(`${QUOTE_API_URL}?id=${encodeURIComponent(code)}`);
            if (!res.ok) throw new Error('HTTP ' + res.status);
            let j = await res.json();
            if (Array.isArray(j)) j = j[0];
            if (!j || j.error) throw new Error('견적서를 찾지 못했습니다');
            견적 = j;
        } catch (e) {
            showToast('견적서를 못 받았습니다 (' + e.message + ')', 'danger');
            return null;
        }
        const 현장품목 = ((currentDetailData && currentDetailData.masterItems) || []).map((m) => m && m.품목명).filter(Boolean);
        const 이미 = new Set(((currentDetailData && currentDetailData.activeItems) || []));
        const r = 견적_짝짓기(견적.라인들, 현장품목);
        const 새것 = r.짝.filter((n) => !이미.has(n));
        let 성공 = 0, 실패 = 0;
        for (let i = 0; i < 새것.length; i++) {
            try {
                const res = await fetchWithTimeout(API_SAVE_URL, {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ type: 'toggle_item_create', projectCode: activeProjectCode, itemName: 새것[i] }),
                });
                if (!res.ok) throw new Error('HTTP ' + res.status);
                성공 += 1;
            } catch (e) { 실패 += 1; }
        }
        if (성공) await showProjectDetail(activeProjectCode);   // 켠 품목이 화면에 바로 보이게 다시 받는다
        const 말 = [
            성공 ? `시공품목 ${성공}개를 켰습니다` : '새로 켤 품목이 없습니다',
            r.짝.length - 새것.length ? `이미 ${r.짝.length - 새것.length}개` : '',
            실패 ? `실패 ${실패}개` : '',
            r.짝없음.length ? `짝 없는 품목 ${r.짝없음.length}개(${r.짝없음.slice(0, 3).join(', ')}${r.짝없음.length > 3 ? '…' : ''})는 직접 고르세요` : '',
        ].filter(Boolean).join(' · ');
        showToast(말, 실패 ? 'warning' : 'success');
        return { 성공, 실패, 짝없음: r.짝없음 };
    }
    window.applyQuoteItemsForActiveProject = function () {
        const code = 견적코드읽기(activeProjectCode);
        if (!code) { showToast('먼저 방문견적서를 고르세요.'); 견적고르기(); return; }
        견적대로품목켜기(code);
    };

    // 가벼운 고르기 창 (관리자 앱에는 공용 모달이 없어 여기서 만든다)
    function 견적고르기창(list, info, 정산들) {
        정산들 = 정산들 || [];
        const old = document.getElementById('quotePickOverlay');
        if (old) old.remove();
        const cur = 견적코드읽기(activeProjectCode);
        const 내거래처 = (p) => info && info.clientId && p.현장관리_거래처ID === info.clientId;
        const sorted = list.slice().sort((a, b) =>
            (내거래처(b) - 내거래처(a)) || String(b.발행일시 || '').localeCompare(String(a.발행일시 || '')));
        const 이거래처수 = sorted.filter(내거래처).length;
        const 원 = (n) => Math.round(n || 0).toLocaleString('ko-KR') + '원';
        const 날 = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : `${d.getMonth() + 1}/${d.getDate()}`; };
        const ov = document.createElement('div');
        ov.id = 'quotePickOverlay';
        ov.innerHTML = `
            <div class="qp-box">
              <div class="qp-head">
                <b>📄 견적서 고르기</b>
                <button type="button" class="qp-x" aria-label="닫기">✕</button>
              </div>
              <p class="qp-sub">${info && info.clientName ? `이 현장의 거래처: <b>${info.clientName}</b> (위에 먼저 나옵니다)` : '일정 앱과 이어진 현장이 아니라 최신순으로 보여줍니다'}</p>
              <input type="text" class="qp-find" placeholder="현장명으로 찾기" autocomplete="off">
              <div class="qp-list"></div>
              <div class="qp-foot">
                <button type="button" class="qp-manual">코드 직접 입력</button>
                ${cur ? '<button type="button" class="qp-clear">연결 끊기</button>' : ''}
              </div>
            </div>`;
        document.body.appendChild(ov);
        const listEl = ov.querySelector('.qp-list');
        const 시각 = (iso) => { const d = new Date(iso); if (isNaN(d)) return ''; const h = d.getHours();
            return `${d.getMonth() + 1}/${d.getDate()} ${h < 12 ? '오전' : '오후'} ${(h % 12) || 12}:${String(d.getMinutes()).padStart(2, '0')}`; };
        // 가장 최근 발행 (정산 + 이 현장 방문견적) 에 '최신'
        const 최신코드 = 정산들.concat(sorted.filter((p) => info && info.site && p.현장관리_현장ID === info.site.id))
            .filter((p) => p.발행일시).sort((a, b) => String(b.발행일시).localeCompare(String(a.발행일시))).map((p) => p.견적코드)[0] || '';
        const 그리기 = (찾는말) => {
            const q = String(찾는말 || '').trim();
            const rows = sorted.filter((p) => !q || String(p.현장명 || '').indexOf(q) >= 0).slice(0, 60);
            // 맨 위: 이 현장 정산 견적서 (찾는 말이 있으면 숨김 — 정산은 이 현장 것뿐이라 이름으로 찾을 일이 없다)
            let html = '', 머리냄 = { mine: false, other: false };
            const 정산줄 = q ? [] : 정산들;
            if (정산줄.length) {
                html += `<div class="qp-group settle">🧮 이 현장 정산 견적서 ${정산줄.length}건</div>`;
                정산줄.forEach((p, k) => {
                    html += `
                <button type="button" class="qp-row settle${p.견적코드 === cur ? ' on' : ''}" data-s="${k}">
                  <span class="qp-t">${(p.현장명 ? p.현장명 + ' ' : '').replace(/</g, '&lt;')}정산견적서${p.견적코드 === 최신코드 && p.견적코드 !== cur ? '<em class="new">최신</em>' : ''}${p.견적코드 === cur ? '<em class="now">지금 연결됨</em>' : ''}</span>
                  <span class="qp-m">${[시각(p.발행일시), p.총액 ? 원(p.총액) : '', 견적짧은주소(p.견적코드)].filter(Boolean).join(' · ')}</span>
                </button>`;
                });
            }
            rows.forEach((p, i) => {
                const mine = 내거래처(p);
                if (mine && !머리냄.mine) { 머리냄.mine = true; html += `<div class="qp-group mine">${(info && info.clientName) ? String(info.clientName).replace(/</g, '&lt;') : '이 거래처'} 견적 ${이거래처수}건</div>`; }
                if (!mine && !머리냄.other && 이거래처수) { 머리냄.other = true; html += '<div class="qp-group">다른 거래처 · 거래처 없음</div>'; }
                html += `
                <button type="button" class="qp-row${mine ? ' mine' : ''}${p.견적코드 === cur ? ' on' : ''}" data-i="${i}">
                  <span class="qp-t">${(p.현장명 || '(이름 없음)').replace(/</g, '&lt;')}${p.견적코드 === 최신코드 && p.견적코드 !== cur ? '<em class="new">최신</em>' : ''}${p.견적코드 === cur ? '<em class="now">지금 연결됨</em>' : ''}</span>
                  <span class="qp-m">${[날(p.발행일시), p.총액 ? 원(p.총액) : '', '/q/' + p.견적코드,
                      p.현장관리_거래처명 && !mine ? String(p.현장관리_거래처명).replace(/</g, '&lt;') : ''].filter(Boolean).join(' · ')}</span>
                </button>`;
            });
            listEl.innerHTML = (rows.length || 정산줄.length) ? html : '<p class="qp-none">찾는 견적서가 없습니다.</p>';
            listEl.querySelectorAll('.qp-row[data-s]').forEach((b) => {
                b.onclick = () => {
                    const p = 정산줄[+b.dataset.s];
                    견적코드저장(activeProjectCode, p.견적코드);
                    ov.remove();
                    showToast('정산 견적서를 이 현장에 이었습니다.');
                    window.open(견적보기주소(p.견적코드), '_blank');
                };
            });
            listEl.querySelectorAll('.qp-row[data-i]').forEach((b) => {
                b.onclick = async () => {
                    const p = rows[+b.dataset.i];
                    견적코드저장(activeProjectCode, p.견적코드);
                    ov.remove();
                    showToast('방문견적서를 이 현장에 이었습니다.');
                    window.open(견적보기주소(p.견적코드), '_blank');
                    await 견적대로품목켜기(p.견적코드);   // 고른 견적서대로 시공품목까지 켠다
                };
            });
        };
        그리기('');
        ov.querySelector('.qp-find').addEventListener('input', (e) => 그리기(e.target.value));
        ov.querySelector('.qp-x').onclick = () => ov.remove();
        ov.addEventListener('click', (e) => { if (e.target === ov) ov.remove(); });
        ov.querySelector('.qp-manual').onclick = () => { ov.remove(); const c = 견적물어보기(!!cur); if (c) window.open(견적보기주소(c), '_blank'); };
        const clearBtn = ov.querySelector('.qp-clear');
        if (clearBtn) clearBtn.onclick = () => { 견적코드저장(activeProjectCode, ''); ov.remove(); showToast('방문견적 연결을 끊었습니다.'); };
    }
    function 견적고르기() {
        if (!activeProjectCode) { showToast('현장을 먼저 여세요.'); return; }
        const info = 이어진현장();
        showToast('견적 목록을 불러오는 중…');
        // 이 현장 정산 견적서와 방문견적 목록을 따로 받는다 — 한쪽을 못 받아도 다른 쪽으로 고른다 (2026-11-16)
        const 방문 = 발행목록받기().then((l) => ({ list: l }), (e) => ({ err: e }));
        const 정산 = 정산목록받기(activeProjectCode).catch(() => []);
        Promise.all([방문, 정산]).then(([q, s]) => {
            const list = q.list || [];
            if (!list.length && !s.length) {
                showToast(q.err ? '견적 목록을 못 받았습니다 (' + q.err.message + ') — 코드를 직접 넣어 주세요.' : '발행된 견적서가 없습니다.');
                견적물어보기(false);
                return;
            }
            if (q.err) showToast('방문견적 목록은 못 받았습니다 (' + q.err.message + ')');
            견적고르기창(list, info, s);
        });
    }
    // 이미 이어진 현장에서 버튼을 누르면 뜨는 작은 메뉴 — 잘못 골랐을 때 바로 바꾸거나 끊는다
    function 견적메뉴(code) {
        const old = document.getElementById('quotePickOverlay');
        if (old) old.remove();
        const ov = document.createElement('div');
        ov.id = 'quotePickOverlay';
        ov.innerHTML = `
            <div class="qp-box qp-menu">
              <div class="qp-head"><b>📄 ${정산코드인가(code) ? '정산 견적서' : '방문견적'}</b><button type="button" class="qp-x" aria-label="닫기">✕</button></div>
              <p class="qp-sub">이 현장에 이어 둔 견적서: <b>${견적짧은주소(code)}</b></p>
              <div class="qp-foot qp-menu-list">
                <button type="button" data-a="open">🔗 견적서 열기</button>
                ${정산코드인가(code) ? '' : '<button type="button" data-a="items">🛠 견적서대로 시공품목 켜기</button>'}
                <button type="button" data-a="pick">🔁 다른 견적서 고르기</button>
                <button type="button" class="qp-clear" data-a="clear">✕ 연결 해제</button>
              </div>
            </div>`;
        document.body.appendChild(ov);
        ov.querySelector('.qp-x').onclick = () => ov.remove();
        ov.addEventListener('click', (e) => { if (e.target === ov) ov.remove(); });
        ov.querySelectorAll('button[data-a]').forEach((b) => {
            b.onclick = () => {
                const a = b.dataset.a;
                ov.remove();
                if (a === 'open') window.open(견적보기주소(code), '_blank');
                else if (a === 'items') 견적대로품목켜기(code);
                else if (a === 'pick') 견적고르기();
                else if (a === 'clear') { 견적코드저장(activeProjectCode, ''); showToast('방문견적 연결을 끊었습니다.'); }
            };
        });
    }
    window.openQuoteForActiveProject = function () {
        if (!activeProjectCode) { showToast('현장을 먼저 여세요.'); return; }
        const code = 견적코드읽기(activeProjectCode);
        if (code) { 견적메뉴(code); return; }   // 이미 이어졌으면 열기·품목 켜기·바꾸기·해제 메뉴
        견적고르기();                            // 아직이면 목록에서 고른다
    };
    window.pickQuoteForActiveProject = 견적고르기;
    // 길게 누르면(500ms) 다른 견적서로 바꾸기
    (function () {
        let t = null, moved = false;
        const btnId = 'quoteViewBtn';
        const start = () => { moved = false; t = setTimeout(() => { t = null; if (!moved && activeProjectCode) 견적고르기(); }, 500); };
        const cancel = () => { if (t) { clearTimeout(t); t = null; } };
        document.addEventListener('touchstart', (e) => { if (e.target.closest && e.target.closest('#' + btnId)) start(); }, { passive: true });
        document.addEventListener('touchmove', () => { moved = true; cancel(); }, { passive: true });
        document.addEventListener('touchend', cancel);
        document.addEventListener('mousedown', (e) => { if (e.target.closest && e.target.closest('#' + btnId)) start(); });
        document.addEventListener('mouseup', cancel);
    })();

    // 현장 상세화면 상단 "📸 원본사진 찍기" 버튼용 - 현재 열려있는 현장 기준으로 캡처 팝업을 엶
    window.openRawPhotoCaptureForActiveProject = function() {
        if (!activeProjectCode) return;
        const name = (currentDetailData && currentDetailData.project && currentDetailData.project.현장명) || '';
        openRawPhotoCapture(activeProjectCode, name);
    };

    // 현장 상세화면 상단 "📷 원본사진 보기" 버튼용 - 기존 사진 갤러리를 원본사진만 체크된 상태로 엶
    window.openRawPhotoGalleryForActiveProject = function() {
        if (!activeProjectCode) return;
        const name = (currentDetailData && currentDetailData.project && currentDetailData.project.현장명) || '';
        openProjectPhotoGallery(activeProjectCode, name, '원본');
    };

    window.closeRawPhotoZoneModal = function() {
        document.getElementById('rawPhotoZoneModal').style.display = 'none';
        rawPhotoTargetProject = null;
    };

    function showRawPhotoZoneStep() {
        document.getElementById('rawPhotoZoneStep').style.display = 'block';
        document.getElementById('rawPhotoActionStep').style.display = 'none';
    }

    window.backToRawPhotoZoneStep = function() {
        showRawPhotoZoneStep();
    };

    // 방을 고르면 (층 선택값과 합쳐서) "촬영하기 / 앨범에서 선택" 2단계 화면으로 넘어감
    window.selectRawPhotoRoom = function(room) {
        if (!rawPhotoTargetProject) return;
        const floor = document.getElementById('rawPhotoFloorInput').value;
        const zone = composeZone(floor, room);
        rawPhotoSelectedZone = zone;
        document.getElementById('rawPhotoActionZoneLabel').textContent = `📍 ${zone}`;
        document.getElementById('rawPhotoZoneStep').style.display = 'none';
        document.getElementById('rawPhotoActionStep').style.display = 'block';
    };

    window.triggerRawPhotoCamera = function() {
        const input = document.getElementById('rawPhotoFileInputCamera');
        input.value = ''; // 같은 파일을 연속으로 다시 찍어도 change 이벤트가 뜨도록 초기화
        input.click();
    };

    window.triggerRawPhotoGallery = function() {
        const input = document.getElementById('rawPhotoFileInputGallery');
        input.value = '';
        input.click();
    };

    // 촬영/앨범 두 입력 모두 같은 업로드 로직을 공유
    async function uploadRawPhotoFiles(files) {
        const project = rawPhotoTargetProject;
        const zone = rawPhotoSelectedZone;
        if (files.length === 0 || !project || !zone) return;

        showLoading(`원본사진 업로드 중... (0/${files.length})`);
        let successCount = 0;
        for (let i = 0; i < files.length; i++) {
            try {
                const formData = new FormData();
                formData.append('projectCode', project.id);
                formData.append('구역', zone);
                formData.append('image', files[i]);
                const response = await fetchWithTimeout(API_RAW_PHOTO_UPLOAD_URL, { method: 'POST', body: formData }, 30000);
                if (!response.ok) throw new Error('업로드 실패');
                successCount++;
                showLoading(`원본사진 업로드 중... (${successCount}/${files.length})`);
            } catch (error) {
                console.error(error);
            }
        }
        hideLoading();

        if (successCount === files.length) {
            showToast(`📸 ${zone} 원본사진 ${successCount}장 업로드 완료!`);
        } else {
            showToast(`${successCount}/${files.length}장만 업로드되었습니다. 신호가 약한 곳인지 확인해 주세요.`, "danger");
        }

        // 같은 구역이나 다른 구역 사진을 이어서 올릴 수 있게 구역 선택 화면으로 복귀 (닫고 싶으면 팝업의 닫기 버튼 사용)
        rawPhotoTargetProject = project;
        document.getElementById('rawPhotoZoneModalTitle').textContent = `📸 ${project.name} - 원본사진`;
        showRawPhotoZoneStep();
        document.getElementById('rawPhotoZoneModal').style.display = 'flex';
    }

    document.getElementById('rawPhotoFileInputCamera').addEventListener('change', (e) => {
        startRawPhotoAnnotateQueue(Array.from(e.target.files || []));
    });
    document.getElementById('rawPhotoFileInputGallery').addEventListener('change', (e) => {
        startRawPhotoAnnotateQueue(Array.from(e.target.files || []));
    });

    // ===== 원본사진 마킹(주석) 편집기 =====
    // 촬영/앨범으로 고른 사진을 바로 올리지 않고, 사각형/원/화살표로 구역을 표시하고
    // 시공방법·주의사항 등 텍스트 코멘트를 얹은 뒤 업로드하기 위한 캔버스 편집기.
    // 여러 장을 한번에 골랐을 때는 한 장씩 순서대로 편집하고, 다 끝나면 한번에 업로드한다.
    const ANNOTATE_MAX_DIM = 1600; // 캔버스 해상도(=최종 업로드 해상도) 상한. 화면 표시는 CSS로 축소되고, 그리기 좌표는 이 해상도 기준.
    let annotateQueue = [];       // 편집 대기 중인 원본 File 목록
    let annotateIndex = 0;        // 지금 편집 중인 사진의 큐 인덱스
    let annotateResultFiles = []; // 편집(또는 건너뛰기) 완료된 File 목록 - 큐가 끝나면 한번에 업로드
    let annotateImage = null;     // 현재 캔버스에 그려진 원본 이미지(ImageBitmap)
    let annotateShapes = [];      // 현재 사진에 그려진 도형/텍스트 목록
    let annotateTool = 'rect';    // rect | circle | arrow | text
    let annotateColor = '#ef4444';
    let annotateDragStart = null; // 드래그 중인 도형의 시작점 {x,y}
    let annotateDragCurrent = null; // 드래그 중인 도형의 현재점 {x,y} (미리보기용)
    let annotateTextPos = null;   // 텍스트 도구로 탭한 위치(캔버스 좌표) - 입력 확정 대기중
    let annotateEditMode = false; // true면 '원본사진 보기'에서 기존 사진을 다시 여는 편집 모드 (새 촬영 큐가 아님)
    let annotateEditRawId = null; // 편집 모드에서 지금 고치고 있는 원본사진 레코드ID

    function startRawPhotoAnnotateQueue(files) {
        if (files.length === 0) return;
        annotateEditMode = false;
        annotateEditRawId = null;
        annotateQueue = files;
        annotateIndex = 0;
        annotateResultFiles = [];
        setAnnotateFooterMode('capture');
        document.getElementById('rawPhotoZoneModal').style.display = 'none';
        document.getElementById('rawPhotoAnnotateModal').style.display = 'flex';
        loadAnnotatePhoto();
    }

    // '원본사진 보기' 확대보기에서 ✏️ 편집을 눌렀을 때 - 기존에 올라간 사진을 그대로 불러와서 이어서 마킹
    window.startRawPhotoAnnotateEdit = async function(rawId, url) {
        annotateEditMode = true;
        annotateEditRawId = rawId;
        annotateQueue = [];
        annotateIndex = 0;
        annotateResultFiles = [];
        setAnnotateFooterMode('edit');
        document.getElementById('annotateProgressLabel').textContent = '사진 편집';
        annotateShapes = [];
        annotateDragStart = null;
        annotateDragCurrent = null;
        hideAnnotateTextInput();
        document.getElementById('rawPhotoAnnotateModal').style.display = 'flex';

        showLoading('사진을 불러오는 중...');
        try {
            const res = await fetch(url);
            if (!res.ok) throw new Error('사진을 불러오지 못했습니다');
            const blob = await res.blob();
            await loadAnnotateImageFromBlob(blob);
        } catch (e) {
            showToast('사진을 불러오지 못했습니다: ' + e.message, 'danger');
            window.cancelRawPhotoAnnotateQueue();
        } finally {
            hideLoading();
        }
    };

    // 편집기 하단 버튼 문구/동작을 촬영모드(다음 사진으로 넘어감) / 편집모드(그 자리에서 저장)에 맞게 바꿈
    function setAnnotateFooterMode(mode) {
        const skipBtn = document.getElementById('annotateSkipBtn');
        const saveBtn = document.getElementById('annotateSaveBtn');
        if (mode === 'edit') {
            skipBtn.textContent = '취소';
            saveBtn.textContent = '✔ 저장';
        } else {
            skipBtn.textContent = '건너뛰기';
            saveBtn.textContent = '✔ 저장하고 다음';
        }
    }

    // File/Blob 이미지를 편집 캔버스에 그려넣는 공통 로직 (새 촬영 큐 / 기존 사진 편집 둘 다 공유)
    async function loadAnnotateImageFromBlob(blobOrFile) {
        const bitmap = await createImageBitmap(blobOrFile);
        let w = bitmap.width, h = bitmap.height;
        if (w > ANNOTATE_MAX_DIM || h > ANNOTATE_MAX_DIM) {
            const scale = ANNOTATE_MAX_DIM / Math.max(w, h);
            w = Math.round(w * scale);
            h = Math.round(h * scale);
        }
        const canvas = document.getElementById('annotateCanvas');
        canvas.width = w;
        canvas.height = h;

        const offscreen = document.createElement('canvas');
        offscreen.width = w;
        offscreen.height = h;
        offscreen.getContext('2d').drawImage(bitmap, 0, 0, w, h);
        annotateImage = offscreen;
        bitmap.close && bitmap.close();

        redrawAnnotateCanvas();
    }

    async function loadAnnotatePhoto() {
        const file = annotateQueue[annotateIndex];
        document.getElementById('annotateProgressLabel').textContent =
            annotateQueue.length > 1 ? `${annotateIndex + 1} / ${annotateQueue.length}장` : '사진 표시';
        annotateShapes = [];
        annotateDragStart = null;
        annotateDragCurrent = null;
        hideAnnotateTextInput();
        await loadAnnotateImageFromBlob(file);
    }

    window.setAnnotateTool = function(tool) {
        annotateTool = tool;
        document.querySelectorAll('.annotate-tool-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.tool === tool);
        });
    };

    window.setAnnotateColor = function(color) {
        annotateColor = color;
        document.querySelectorAll('.annotate-color-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.color === color);
        });
    };

    window.undoAnnotate = function() {
        annotateShapes.pop();
        redrawAnnotateCanvas();
    };

    function redrawAnnotateCanvas() {
        const canvas = document.getElementById('annotateCanvas');
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(annotateImage, 0, 0);
        annotateShapes.forEach(s => drawAnnotateShape(ctx, s));
        if (annotateDragStart && annotateDragCurrent && annotateTool !== 'text') {
            drawAnnotateShape(ctx, {
                type: annotateTool,
                x1: annotateDragStart.x, y1: annotateDragStart.y,
                x2: annotateDragCurrent.x, y2: annotateDragCurrent.y,
                color: annotateColor
            });
        }
    }

    function drawAnnotateShape(ctx, s) {
        const lineWidth = Math.max(4, Math.round(annotateImage.width / 260));
        if (s.type === 'rect') {
            ctx.strokeStyle = s.color;
            ctx.lineWidth = lineWidth;
            ctx.strokeRect(Math.min(s.x1, s.x2), Math.min(s.y1, s.y2), Math.abs(s.x2 - s.x1), Math.abs(s.y2 - s.y1));
        } else if (s.type === 'circle') {
            const cx = (s.x1 + s.x2) / 2, cy = (s.y1 + s.y2) / 2;
            const rx = Math.abs(s.x2 - s.x1) / 2, ry = Math.abs(s.y2 - s.y1) / 2;
            ctx.strokeStyle = s.color;
            ctx.lineWidth = lineWidth;
            ctx.beginPath();
            ctx.ellipse(cx, cy, Math.max(rx, 1), Math.max(ry, 1), 0, 0, Math.PI * 2);
            ctx.stroke();
        } else if (s.type === 'arrow') {
            const headLen = lineWidth * 4.5;
            const angle = Math.atan2(s.y2 - s.y1, s.x2 - s.x1);
            ctx.strokeStyle = s.color;
            ctx.fillStyle = s.color;
            ctx.lineWidth = lineWidth;
            ctx.beginPath();
            ctx.moveTo(s.x1, s.y1);
            ctx.lineTo(s.x2, s.y2);
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(s.x2, s.y2);
            ctx.lineTo(s.x2 - headLen * Math.cos(angle - Math.PI / 6), s.y2 - headLen * Math.sin(angle - Math.PI / 6));
            ctx.lineTo(s.x2 - headLen * Math.cos(angle + Math.PI / 6), s.y2 - headLen * Math.sin(angle + Math.PI / 6));
            ctx.closePath();
            ctx.fill();
        } else if (s.type === 'text') {
            const fontSize = Math.max(24, Math.round(annotateImage.width / 34));
            ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Malgun Gothic", sans-serif`;
            const padX = fontSize * 0.35, padY = fontSize * 0.28;
            const metrics = ctx.measureText(s.text);
            const boxW = metrics.width + padX * 2;
            const boxH = fontSize + padY * 2;
            ctx.fillStyle = s.color;
            ctx.fillRect(s.x1, s.y1, boxW, boxH);
            ctx.fillStyle = '#ffffff';
            ctx.textBaseline = 'middle';
            ctx.fillText(s.text, s.x1 + padX, s.y1 + boxH / 2);
        }
    }

    // 화면(CSS) 좌표 → 캔버스 실제 픽셀 좌표로 변환 (캔버스가 CSS로 축소 표시되므로 배율 보정 필요)
    function getAnnotateCanvasPos(evt) {
        const canvas = document.getElementById('annotateCanvas');
        const rect = canvas.getBoundingClientRect();
        const scaleX = canvas.width / rect.width;
        const scaleY = canvas.height / rect.height;
        return {
            x: (evt.clientX - rect.left) * scaleX,
            y: (evt.clientY - rect.top) * scaleY
        };
    }

    (function setupAnnotateCanvasEvents() {
        const canvas = document.getElementById('annotateCanvas');
        canvas.addEventListener('pointerdown', (e) => {
            const pos = getAnnotateCanvasPos(e);
            if (annotateTool === 'text') {
                showAnnotateTextInput(pos);
                return;
            }
            annotateDragStart = pos;
            annotateDragCurrent = pos;
        });
        canvas.addEventListener('pointermove', (e) => {
            if (!annotateDragStart) return;
            annotateDragCurrent = getAnnotateCanvasPos(e);
            redrawAnnotateCanvas();
        });
        canvas.addEventListener('pointerup', (e) => {
            if (!annotateDragStart) return;
            const pos = getAnnotateCanvasPos(e);
            const moved = Math.hypot(pos.x - annotateDragStart.x, pos.y - annotateDragStart.y) > 6;
            if (moved) {
                annotateShapes.push({
                    type: annotateTool,
                    x1: annotateDragStart.x, y1: annotateDragStart.y,
                    x2: pos.x, y2: pos.y,
                    color: annotateColor
                });
            }
            annotateDragStart = null;
            annotateDragCurrent = null;
            redrawAnnotateCanvas();
        });
    })();

    function showAnnotateTextInput(pos) {
        annotateTextPos = pos;
        const canvas = document.getElementById('annotateCanvas');
        const rect = canvas.getBoundingClientRect();
        const wrap = document.getElementById('annotateTextInputWrap');
        const cssScale = rect.width / canvas.width;
        wrap.style.left = `${pos.x * cssScale}px`;
        wrap.style.top = `${pos.y * cssScale}px`;
        wrap.style.display = 'flex';
        const input = document.getElementById('annotateTextInput');
        input.value = '';
        setTimeout(() => input.focus(), 50);
    }

    function hideAnnotateTextInput() {
        document.getElementById('annotateTextInputWrap').style.display = 'none';
        annotateTextPos = null;
    }

    window.confirmAnnotateText = function() {
        const input = document.getElementById('annotateTextInput');
        const text = input.value.trim();
        if (text && annotateTextPos) {
            annotateShapes.push({ type: 'text', x1: annotateTextPos.x, y1: annotateTextPos.y, text, color: annotateColor });
        }
        hideAnnotateTextInput();
        redrawAnnotateCanvas();
    };

    window.cancelAnnotateText = function() {
        hideAnnotateTextInput();
    };

    // 지금 사진은 마킹 없이 원본 그대로 업로드 목록에 담기 (편집모드에서는 "취소"로 동작 - cancelRawPhotoAnnotateQueue가 처리)
    window.skipRawPhotoAnnotate = function() {
        if (annotateEditMode) {
            window.cancelRawPhotoAnnotateQueue();
            return;
        }
        annotateResultFiles.push(annotateQueue[annotateIndex]);
        advanceAnnotateQueue();
    };

    // 지금 사진에 그린 도형/텍스트를 이미지에 합성해서 저장
    // - 촬영모드: 업로드 목록에 담아뒀다가 큐가 끝나면 한번에 업로드
    // - 편집모드: 그 자리에서 바로 raw-photo-update로 덮어쓰기
    window.saveRawPhotoAnnotate = async function() {
        if (annotateEditMode) {
            const canvas = document.getElementById('annotateCanvas');
            const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.9));
            showLoading('저장 중...');
            try {
                const formData = new FormData();
                formData.append('recordId', annotateEditRawId);
                formData.append('image', blob, 'photo.jpg');
                const response = await fetchWithTimeout(API_RAW_PHOTO_UPDATE_URL, { method: 'POST', body: formData }, 30000);
                if (!response.ok) throw new Error('저장 실패');
                showToast('✏️ 원본사진이 수정되었습니다.');
                finishRawPhotoAnnotateEdit();
            } catch (e) {
                showToast('저장 실패: ' + e.message, 'danger');
            } finally {
                hideLoading();
            }
            return;
        }

        if (annotateShapes.length === 0) {
            annotateResultFiles.push(annotateQueue[annotateIndex]);
            advanceAnnotateQueue();
            return;
        }
        const canvas = document.getElementById('annotateCanvas');
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.9));
        const originalName = annotateQueue[annotateIndex].name || 'photo.jpg';
        const markedFile = new File([blob], originalName.replace(/\.\w+$/, '') + '_marked.jpg', { type: 'image/jpeg' });
        annotateResultFiles.push(markedFile);
        advanceAnnotateQueue();
    };

    function advanceAnnotateQueue() {
        annotateIndex++;
        if (annotateIndex < annotateQueue.length) {
            loadAnnotatePhoto();
        } else {
            document.getElementById('rawPhotoAnnotateModal').style.display = 'none';
            const filesToUpload = annotateResultFiles;
            annotateQueue = [];
            annotateResultFiles = [];
            document.getElementById('rawPhotoZoneModal').style.display = 'flex';
            uploadRawPhotoFiles(filesToUpload);
        }
    }

    // 편집모드 저장 성공 후 - 편집기를 닫고 갤러리로 돌아가서 목록을 새로고침 (수정된 사진이 바로 반영되게)
    function finishRawPhotoAnnotateEdit() {
        annotateEditMode = false;
        annotateEditRawId = null;
        document.getElementById('rawPhotoAnnotateModal').style.display = 'none';
        if (galleryActiveRecordId) {
            openProjectPhotoGallery(galleryActiveRecordId, galleryActiveProjectName, '원본');
        }
    }

    // 편집기 전체를 취소
    // - 촬영모드: 지금까지 편집/건너뛴 사진들까지 전부 버리고 업로드하지 않음 (확인 필요)
    // - 편집모드: 그냥 갤러리로 되돌아감 (원본은 그대로 있으니 확인 불필요)
    window.cancelRawPhotoAnnotateQueue = function() {
        if (annotateEditMode) {
            annotateEditMode = false;
            annotateEditRawId = null;
            document.getElementById('rawPhotoAnnotateModal').style.display = 'none';
            document.getElementById('photoGalleryModal').style.display = 'flex';
            return;
        }
        if (!confirm('지금까지 표시한 내용이 모두 취소됩니다. 그만둘까요?')) return;
        annotateQueue = [];
        annotateResultFiles = [];
        document.getElementById('rawPhotoAnnotateModal').style.display = 'none';
        document.getElementById('rawPhotoZoneModal').style.display = 'flex';
    };

    // 시공사진/밑작업 사진 체크박스로 걸러낸 목록 (구역 탭/그리드가 공통으로 이 목록을 기준으로 삼음)
    function getGalleryTypeFilteredPhotos() {
        return galleryAllPhotos.filter(p => galleryTypeFilter[p.type]);
    }

    window.toggleGalleryTypeFilter = function(type) {
        galleryTypeFilter[type] = !galleryTypeFilter[type];
        galleryActiveZone = '전체'; // 필터 바뀌면 지금 보던 구역 탭이 비어있을 수 있어 전체로 되돌림
        renderGalleryZoneTabs();
        renderGalleryPhotoGrid();
    };

    // 사진에 실제로 찍힌 구역들만, 층→방 순서로 정렬해서 탭으로 노출 ("전체" 탭이 항상 맨 앞)
    // 2층, 3층 등 새 구역이 나와도 고정 목록에 없다고 누락되지 않고 자동으로 탭이 생김
    function renderGalleryZoneTabs() {
        const container = document.getElementById('galleryZoneTabs');
        const visiblePhotos = getGalleryTypeFilteredPhotos();
        const zonesPresent = sortZones([...new Set(visiblePhotos.map(p => p.구역).filter(Boolean))]);
        const tabs = ['전체', ...zonesPresent];

        container.innerHTML = tabs.map(zone => {
            const count = zone === '전체' ? visiblePhotos.length : visiblePhotos.filter(p => p.구역 === zone).length;
            return `<button type="button" class="gallery-zone-tab ${zone === galleryActiveZone ? 'active' : ''}" onclick="filterGalleryByZone('${zone}')">${zone} (${count})</button>`;
        }).join('');
    }

    window.filterGalleryByZone = function(zone) {
        galleryActiveZone = zone;
        renderGalleryZoneTabs();
        renderGalleryPhotoGrid();
    };

    function renderGalleryPhotoGrid() {
        const grid = document.getElementById('galleryPhotoGrid');
        const visiblePhotos = getGalleryTypeFilteredPhotos();
        const photos = galleryActiveZone === '전체'
            ? visiblePhotos
            : visiblePhotos.filter(p => p.구역 === galleryActiveZone);

        galleryFilteredPhotos = photos; // 라이트박스 이전/다음 탐색은 지금 보이는(필터링된) 목록 기준

        if (photos.length === 0) {
            grid.innerHTML = `<div class="empty-state">시공 완료된 사진이 아직 없습니다.</div>`;
            return;
        }

        // 사진마다 어느 구역/품목인지 캡션으로 함께 표시 ("전체" 탭에서도 구분 가능하게).
        // 체크박스가 2개 이상 켜져서 섞여 보일 때는 어느 종류인지도 같이 표시. 원본사진은 품목명이 없음
        const showTypeLabel = Object.values(galleryTypeFilter).filter(Boolean).length > 1;
        grid.innerHTML = photos.map((p, idx) => `
            <div class="gallery-photo-tile" onclick="openGalleryLightbox(${idx})">
                <img src="${p.url}" alt="${p.품목명 || p.구역}" loading="lazy">
                <div class="gallery-photo-caption">${p.구역}${p.품목명 ? ` · ${p.품목명}` : ''}${showTypeLabel ? ` · ${p.type}` : ''}</div>
            </div>
        `).join('');
    }

    window.openGalleryLightbox = function(index) {
        galleryLightboxIndex = index;
        showGalleryLightboxPhoto();
        // 사진 삭제는 관리자만. 현장소장 링크(?code=)로 들어온 팀장님에게는 🗑 버튼을 아예 안 보여줌
        document.getElementById('galleryLightboxDeleteBtn').style.display = isScopedManagerView ? 'none' : 'flex';
        document.getElementById('galleryLightbox').style.display = 'flex';
    };

    // 원본사진 확대보기에서 ✏️ 버튼으로 구역표시/코멘트 편집기를 다시 엶 (원본사진만 - rawId가 있어야 저장 대상 특정 가능)
    window.editGalleryPhoto = function() {
        const photo = galleryFilteredPhotos[galleryLightboxIndex];
        if (!photo || photo.type !== '원본' || !photo.rawId) return;
        document.getElementById('galleryLightbox').style.display = 'none';
        startRawPhotoAnnotateEdit(photo.rawId, photo.url);
    };

    // 확대보기에서 지금 보고 있는 사진 삭제 (잘못 올린 사진을 기사님 앱에 들어가지 않고 바로 지우기 위한 용도)
    // - 시공/밑작업: 기사님 앱의 deletePhoto와 완전히 같은 delete_photo 페이로드 → 해당 슬롯만 비워져서 다른 슬롯 위치가 안 밀림
    // - 원본: 원본사진 테이블은 레코드 1건 = 사진 1장이라 delete_raw_photo로 레코드 자체를 삭제
    window.deleteGalleryPhoto = async function() {
        if (isScopedManagerView) return;
        const photo = galleryFilteredPhotos[galleryLightboxIndex];
        if (!photo) return;
        if (photo.type === '원본' && !photo.rawId) {
            showToast('원본사진 정보를 다시 불러온 뒤 삭제해 주세요 (새로고침 필요).', 'danger');
            return;
        }
        if (!confirm('이 사진을 삭제할까요?')) return;

        const payload = photo.type === '원본'
            ? { type: 'delete_raw_photo', projectCode: galleryActiveRecordId, recordId: photo.rawId }
            : { type: 'delete_photo', projectCode: galleryActiveRecordId, recordId: photo.taskId, fieldName: photo.fieldName, slotIndex: photo.slotIndex };

        showLoading('사진 삭제 중...');
        try {
            const res = await fetchWithTimeout(API_SAVE_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            if (!res.ok) throw new Error('사진 삭제 실패');

            // 전체 목록에서 빼고 탭/그리드를 다시 그리면 galleryFilteredPhotos도 같이 갱신됨
            galleryAllPhotos = galleryAllPhotos.filter(p => p !== photo);
            renderGalleryZoneTabs();
            renderGalleryPhotoGrid();

            if (galleryFilteredPhotos.length === 0) {
                document.getElementById('galleryLightbox').style.display = 'none';
            } else {
                galleryLightboxIndex = Math.min(galleryLightboxIndex, galleryFilteredPhotos.length - 1);
                showGalleryLightboxPhoto();
            }
            showToast('사진이 삭제되었습니다.');
        } catch (error) {
            console.error(error);
            showToast('사진 삭제에 실패했습니다.', 'danger');
        } finally {
            hideLoading();
        }
    };

    function showGalleryLightboxPhoto() {
        const photo = galleryFilteredPhotos[galleryLightboxIndex];
        if (!photo) return;
        document.getElementById('galleryLightboxImg').src = photo.url;
        document.getElementById('galleryLightboxEditBtn').style.display = (photo.type === '원본' && photo.rawId) ? 'flex' : 'none';
    }

    window.galleryLightboxNext = function() {
        if (galleryFilteredPhotos.length === 0) return;
        galleryLightboxIndex = (galleryLightboxIndex + 1) % galleryFilteredPhotos.length;
        showGalleryLightboxPhoto();
    };

    window.galleryLightboxPrev = function() {
        if (galleryFilteredPhotos.length === 0) return;
        galleryLightboxIndex = (galleryLightboxIndex - 1 + galleryFilteredPhotos.length) % galleryFilteredPhotos.length;
        showGalleryLightboxPhoto();
    };

    window.closeGalleryLightbox = function() {
        // 스와이프 직후에 발생하는 클릭 이벤트로 바로 닫히지 않게 방지
        if (galleryWasSwipe) { galleryWasSwipe = false; return; }
        document.getElementById('galleryLightbox').style.display = 'none';
    };

    // 링크 복사 클립보드 기능
    window.copyLink = function(url) {
        if (!url) {
            showToast("링크 주소가 존재하지 않습니다.", "danger");
            return;
        }
        navigator.clipboard.writeText(url).then(() => {
            showToast("링크복사 완료");
        }).catch(err => {
            console.error(err);
            showToast("복사에 실패했습니다. 수동으로 복사해 주세요.", "danger");
        });
    };

    // 기사님에게 카톡으로 보낼 현장별 접속 링크.
    // n = 현장명(base64url). 카톡 미리보기 카드 제목에 쓴다. 미리보기 봇은 JS를 실행하지 않아서
    // 페이지가 열린 뒤 제목을 바꿔봐야 소용없고, 링크에 실어 보내야 서버가 카드 제목을 만든다.
    // (갤러리 공유 링크와 같은 방식)
    function buildWorkerLink() {
        const name = (currentDetailData && currentDetailData.project && currentDetailData.project.현장명) || '';
        const query = name ? `?n=${toBase64Url(name)}` : '';
        return `${WORKER_APP_BASE_URL}/${activeProjectCode}${query}`;
    }

    window.copyWorkerLink = function() {
        if (activeProjectCode) {
            copyLink(buildWorkerLink());
        }
    };

    window.openWorkerLink = function() {
        if (activeProjectCode) {
            const url = buildWorkerLink();
            // 모바일 브라우저/웹뷰에서는 window.open()이 새 탭 대신 현재 창을 덮어써버리는 경우가 있어,
            // 실제 <a target="_blank"> 클릭을 흉내내는 방식이 더 안정적으로 새 탭을 연다.
            const a = document.createElement('a');
            a.href = url;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
        }
    };

    // 다른 팀장에게 전달할 현장별 개별 링크 - admin.html 자기 자신 주소에 ?code=현장ID만 붙임.
    // 이 링크로 들어오면 암호 없이 바로 그 현장 화면으로 들어가고, 다른 현장 목록/전역 설정은 안 보임 (isScopedManagerView)
    window.copyManagerLink = function() {
        if (activeProjectCode) {
            const baseUrl = window.location.origin + window.location.pathname;
            copyLink(`${baseUrl}?code=${activeProjectCode}`);
        }
    };

    // 제목 줄바꿈 위치는 이 기기(localStorage)에만 기억한다. 실제 현장명은 한 줄로 저장한다 -
    // 드라이브 폴더 검색·노션 제목 등이 현장명을 그대로 쓰기 때문에 이름 안에 줄바꿈을 넣지 않는다.
    const TITLE_BREAK_KEY = 'siteTitleBreaks_v1';
    function loadTitleBreaks() {
        try { return JSON.parse(localStorage.getItem(TITLE_BREAK_KEY)) || {}; } catch (e) { return {}; }
    }
    function titleWithBreaks(projectId, name) {
        const lines = loadTitleBreaks()[projectId];
        return (Array.isArray(lines) && lines.join(' ') === name) ? lines.join('\n') : name;
    }
    function rememberTitleBreaks(projectId, lines) {
        const map = loadTitleBreaks();
        if (lines.length > 1) map[projectId] = lines; else delete map[projectId];
        try { localStorage.setItem(TITLE_BREAK_KEY, JSON.stringify(map)); } catch (e) { /* 저장 실패해도 이름 변경은 계속 */ }
    }

    // 현장명 수정 (제목 앞 연필 아이콘) - 오타 정정이나 동/호수 추가, 제목 줄 나누기용
    window.renameProjectPrompt = function() {
        if (!activeProjectCode) return;
        const current = (currentDetailData && currentDetailData.project && currentDetailData.project.현장명) || '';
        document.getElementById('renameInput').value = titleWithBreaks(activeProjectCode, current);
        document.getElementById('renameModal').style.display = 'flex';
    };

    window.closeRenameModal = function() {
        document.getElementById('renameModal').style.display = 'none';
    };

    window.submitRenameProject = async function() {
        if (!activeProjectCode) return;
        const current = (currentDetailData && currentDetailData.project && currentDetailData.project.현장명) || '';
        const lines = document.getElementById('renameInput').value.split('\n').map(l => l.trim()).filter(l => l);
        if (lines.length === 0) return;
        const newName = lines.join(' ');
        closeRenameModal();
        rememberTitleBreaks(activeProjectCode, lines);
        if (newName === current) {
            detailProjectTitle.textContent = titleWithBreaks(activeProjectCode, current);
            return;
        }

        showLoading("현장명 변경 중...");
        try {
            const response = await fetchWithTimeout(API_SAVE_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    type: 'update_project_name',
                    projectCode: activeProjectCode,
                    newName: newName
                })
            });
            if (!response.ok) throw new Error("현장명 변경 오류");

            // 현장 목록 캐시에도 즉시 반영해서, 뒤로 나갔을 때 재조회 없이 바로 새 이름이 보이게 함
            const project = globalProjectList.find(p => p.id === activeProjectCode);
            if (project) {
                if (project.fields) project.fields.현장명 = newName;
                else project.현장명 = newName;
            }
            refreshListCacheFromMemory();

            showToast("현장명이 변경되었습니다!");
            await showProjectDetail(activeProjectCode);
        } catch (error) {
            console.error(error);
            showToast("현장명 변경에 실패했습니다.", "danger");
        } finally {
            hideLoading();
        }
    };

    // 시공일 배지(달력)에서 날짜를 고르면 바로 저장. 견적 앱에서 날짜 없이 만든 현장을 여기서 채운다.
    // n8n 은 update_project_name 이 newDate 도 받는다 (보낸 것만 바꿈)
    window.saveProjectDate = async function(newDate) {
        if (!activeProjectCode || !newDate || isScopedManagerView) return;
        const current = (currentDetailData && currentDetailData.project && currentDetailData.project.시공일자) || '';
        if (newDate === current) return;

        showLoading("시공일 저장 중...");
        try {
            const response = await fetchWithTimeout(API_SAVE_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ type: 'update_project_name', projectCode: activeProjectCode, newDate: newDate })
            });
            if (!response.ok) throw new Error("시공일 변경 오류");

            // 목록 캐시에도 반영 - 뒤로 나가면 날짜순 자리로 바로 옮겨져 보이게
            const project = globalProjectList.find(p => p.id === activeProjectCode);
            if (project) {
                if (project.fields) project.fields.시공일자 = newDate;
                else project.시공일자 = newDate;
            }
            refreshListCacheFromMemory();

            showToast(`시공일을 ${newDate} 로 저장했습니다!`);
            await showProjectDetail(activeProjectCode);
        } catch (error) {
            console.error(error);
            showToast("시공일 저장에 실패했습니다.", "danger");
            const dateInput = document.getElementById('detailDateInput');
            if (dateInput) dateInput.value = current;
        } finally {
            hideLoading();
        }
    };

    // 6. 새 현장 개설 제출
    window.handleNewProjectSubmit = async function(event) {
        event.preventDefault();

        const name = document.getElementById('newProjectName').value.trim();
        const date = document.getElementById('newProjectDate').value;
        const address = document.getElementById('newProjectAddress').value.trim();
        const notice = document.getElementById('newProjectNotice').value;
        const workers = document.getElementById('newProjectWorkers').value.trim();

        showLoading("신규 현장 등록 중...");
        try {
            const response = await fetchWithTimeout(API_SAVE_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    type: 'create_project',
                    projectName: name,
                    projectDate: date,
                    address: address,
                    notice: notice,
                    workersText: workers
                })
            });

            if (!response.ok) throw new Error("등록 오류");
            
            showToast("현장 등록이 성공적으로 완료되었습니다!");
            closeNewProjectModal();
            loadProjectList(true); // 방금 새로 생겼으니 캐시 말고 무조건 새로 조회
        } catch (error) {
            console.error(error);
            showToast("현장 등록에 실패했습니다. 다시 시도해 주세요.", "danger");
        } finally {
            hideLoading();
        }
    };

    // 7. 상세 화면 진입 및 드래그 앤 드롭 업무 배분

    // 현장 상세 데이터는 조회에 2초 넘게 걸리는데, 폰에서 다른 앱 갔다 오면 브라우저가 탭을 버려서
    // 페이지가 통째로 다시 실행되고 그때마다 이 조회를 처음부터 다시 함 -> 들어올 때마다 로딩창 대기.
    // 그래서 상세 데이터도 목록처럼 세션에 저장해두고, 다시 들어올 땐 저장해둔 화면을 먼저 즉시 띄운 뒤
    // 최신 데이터는 뒤에서 조용히 받아와 바뀐 게 있을 때만 다시 그림.
    const DETAIL_CACHE_PREFIX = 'cachedProjectDetail_';
    // (2026-11-01) 세션 대신 이 기기(localStorage)에 저장 - 앱을 새로 열어도 바로 뜨게. 최근 본 5곳만 남긴다.
    const DETAIL_CACHE_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000; // 너무 오래된 화면은 안 띄움
    const DETAIL_CACHE_KEEP = 5;
    // 에어테이블 사진 주소는 몇 시간 뒤 만료된다 - 이보다 오래된 캐시는 내용이 같아도 새 데이터로 다시 그린다
    const DETAIL_PHOTO_URL_FRESH_MS = 60 * 60 * 1000;

    function readDetailCache(recordId) {
        try {
            const raw = localStorage.getItem(DETAIL_CACHE_PREFIX + recordId);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (!parsed || !parsed.data || !parsed.data.project) return null;
            if (Date.now() - (parsed.savedAt || 0) > DETAIL_CACHE_MAX_AGE_MS) return null;
            return parsed;   // { savedAt, data }
        } catch (e) {
            return null; // 캐시가 깨져있으면 없는 셈 치고 정상 조회
        }
    }

    function writeDetailCache(recordId, data) {
        const key = DETAIL_CACHE_PREFIX + recordId;
        const save = () => localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), data }));
        try {
            save();
        } catch (e) {
            // 저장공간이 꽉 찬 경우 - 다른 현장 캐시를 비우고 한 번만 더, 그래도 안 되면 캐시만 포기
            clearDetailCaches();
            try { save(); } catch (e2) { /* 무시 */ }
        }
        // 최근 본 DETAIL_CACHE_KEEP 곳만 남긴다
        try {
            Object.keys(localStorage)
                .filter(k => k.startsWith(DETAIL_CACHE_PREFIX))
                .map(k => { let t = 0; try { t = JSON.parse(localStorage.getItem(k)).savedAt || 0; } catch (e) { /* 깨진 건 먼저 지움 */ } return [k, t]; })
                .sort((a, b) => b[1] - a[1])
                .slice(DETAIL_CACHE_KEEP)
                .forEach(([k]) => localStorage.removeItem(k));
        } catch (e) { /* 무시 */ }
    }

    function clearDetailCaches() {
        [localStorage, sessionStorage].forEach(store => Object.keys(store)
            .filter(k => k.startsWith(DETAIL_CACHE_PREFIX))
            .forEach(k => store.removeItem(k)));
    }

    // 배정표 화면에 실제로 그려지는 값들만 추려낸 요약본.
    // 사진 URL은 Airtable이 조회할 때마다 새로 발급해서 매번 달라지므로 비교에서 제외 -
    // 이걸로 비교해야 "바뀐 게 없는데 화면만 다시 그려서 펼쳐둔 카드가 접히는" 일이 안 생김
    function detailBoardSignature(data) {
        if (!data) return '';
        const p = data.project || {};
        const tasks = (data.tasks || []).map(t => {
            const f = t.fields || {};
            return [t.id, f.시공품목, f.밑작업기사, f.시공기사, !!f.밑작업완료, !!f.시공완료,
                    f.작업우선순위, f.시공우선순위, f.현장특이사항, f.샤시종류, f.시공면, f.길이m, !!f.시간측정제외, f.샤시크기].join('|');
        });
        return JSON.stringify([p.현장명, p.시공일자, p.공지사항, p.중점체크사항,
                               (data.workers || []).join(','), (data.activeItems || []).join(','), tasks]);
    }

    function applyDetailData(recordId, data) {
        currentDetailData = data;

        // 최신 작업 현황으로 현장 목록 카드의 진행률 캐시도 같이 갱신
        // (재조회 없이도 목록으로 돌아갔을 때 최신 숫자가 보이게)
        const dtasks = currentDetailData.tasks || [];
        projectProgressCache.set(recordId, {
            done: dtasks.filter(t => t.fields.밑작업완료 && t.fields.시공완료).length,
            total: dtasks.length
        });

        // 상세 화면 첫 진입 시 첫 번째 기사님을 자동으로 선택하여 배정표가 바로 열리도록 설정
        if (!activeWorkerName && currentDetailData.workers && currentDetailData.workers.length > 0) {
            activeWorkerName = currentDetailData.workers[0];
        }
    }

    // useCache: 단순히 화면에 들어오기만 하는 경우(앱 재진입 / 현장 카드 클릭)에만 true.
    // 저장 직후 재조회나 🔄 새로고침은 방금 바뀐 내용이 반드시 보여야 하므로 캐시를 쓰지 않음
    async function showProjectDetail(recordId, options = {}) {
        const { useCache = false } = options;

        if (recordId !== activeProjectCode) {
            // 다른 현장으로 이동하는 경우에만 이전 현장의 선택/배정 상태를 초기화
            activeWorkerName = null;
            activeZoneTab = null;
            zonePendingChanges.clear();
            boardPending.clear();
            updateBoardSaveBtn();
        }
        activeProjectCode = recordId;
        갱신_견적버튼();   // 현장이 바뀌면 방문견적 버튼 글씨도 그 현장 기준으로

        const cachedEntry = useCache ? readDetailCache(recordId) : null;
        const cached = cachedEntry ? cachedEntry.data : null;
        if (cached) {
            // 저장해둔 화면을 로딩창 없이 먼저 보여주고, 최신화는 아래에서 뒤따라 진행
            applyDetailData(recordId, cached);
            renderDetailSection();
            showSection('projectDetailSection');
            localStorage.setItem('lastActiveProjectCode', recordId);
        } else {
            showLoading("현장 상세 정보를 불러오는 중...");
        }

        try {
            const response = await fetchWithTimeout(`${API_DETAIL_URL}?code=${recordId}`);
            if (!response.ok) throw new Error("상세조회 실패");

            const result = await response.json();
            // n8n은 데이터를 리턴할 때 항상 배열 [ { ... } ] 형태로 감싸서 주므로, 첫 번째 원소를 꺼내줍니다.
            const data = Array.isArray(result) ? result[0] : result;

            // 응답을 기다리는 사이에 다른 현장으로 옮겨갔으면 지금 보고 있는 화면을 덮어쓰지 않음
            if (activeProjectCode !== recordId) return;

            writeDetailCache(recordId, data);
            const boardChanged = !cached || detailBoardSignature(cached) !== detailBoardSignature(data)
                || Date.now() - (cachedEntry.savedAt || 0) > DETAIL_PHOTO_URL_FRESH_MS;   // 오래된 캐시는 사진 주소 때문에 다시 그림
            applyDetailData(recordId, data);

            // 캐시로 이미 띄워둔 화면은, 실제로 내용이 바뀌었을 때만 다시 그림
            if (boardChanged) renderDetailSection();
            견적으로시간정보채우기(recordId);   // 이어 둔 견적서가 있으면 빈 샤시 종류·길이를 채운다 (시간 기록용)
            if (!cached) {
                showSection('projectDetailSection');
                // 마지막으로 보던 현장을 기억해뒀다가, 앱을 다시 열면 이 현장 화면으로 바로 복귀
                localStorage.setItem('lastActiveProjectCode', recordId);
            }
        } catch (error) {
            console.error(error);
            if (cached) {
                // 화면은 저장해둔 내용으로 이미 떠 있으므로 닫지 않고, 최신화에 실패했다는 것만 알림
                showToast("최신 정보를 받지 못했습니다. 마지막으로 보던 내용입니다.", "danger");
            } else {
                showToast("현장 데이터를 불러오지 못했습니다.", "danger");
                localStorage.removeItem('lastActiveProjectCode');
            }
        } finally {
            hideLoading();
        }
    }

    // 현장 목록 카드의 "⚠️ 미완료 보기" 링크 - 상세화면 들어가자마자 미완료 품목만 바로 보여줌
    window.openProjectIncompleteView = async function(recordId) {
        await showProjectDetail(recordId);
        activeZoneTab = INCOMPLETE_TAB;
        renderZoneAssignBoard();
    };

    // 🔄 버튼 - 현재 보고 있는 현장 데이터를 다시 불러와서 배정표/완료 상태를 최신으로 갱신
    window.refreshBoardData = async function() {
        if (!activeProjectCode) return;
        await showProjectDetail(activeProjectCode);
        showToast("최신 정보로 새로고침했습니다.", "success");
    };


    function renderDetailSection() {
        const p = currentDetailData.project;
        detailProjectTitle.textContent = titleWithBreaks(activeProjectCode, p.현장명);
        const dateParts = String(p.시공일자 || '').split('-');
        detailProjectDate.textContent = `시공일: ${dateParts.length === 3 ? `${Number(dateParts[1])}/${Number(dateParts[2])}` : '미정'}`;
        const dateInput = document.getElementById('detailDateInput');
        if (dateInput) {
            dateInput.value = p.시공일자 || '';
            dateInput.disabled = !!isScopedManagerView; // 현장소장 링크 화면에서는 날짜를 못 바꾼다
        }

        // 공지 및 주의사항 표시
        const noticeEl = document.getElementById('detailProjectNotice');
        if (noticeEl) {
            noticeEl.value = p.공지사항 || "";
        }
        renderQuickTagsInto('detailNoticeQuickTags', 'detailProjectNotice');
        renderNoticeSamplePhotos();

        // 중점체크사항 (사장님 전용 점검 메모장) 렌더링
        renderCheckpointChecklist();

        // 1. 3분할 보드 - 1열 (시공기사 목록) 렌더링
        renderBoardWorkers();

        // 2. 3분할 보드 - 3열 (구역별 품목 활성화 + 기사 배정 매트릭스) 렌더링
        renderZoneAssignBoard();

        // 3. 3분할 보드 - 2열 (배정 내역 리스트) 렌더링
        renderBoardAssignments();
    }

    const INCOMPLETE_TAB = '__INCOMPLETE__'; // 구역 탭 대신 "미완료만 보기"를 고른 상태를 나타내는 특수값

    // 구역별 품목 활성화 + 기사 배정 매트릭스 (구역 탭 + 탭 내 품목 행 리스트)
    function renderZoneAssignBoard() {
        // 저장 툴바는 맨 먼저 맞춘다 - 아래 '미완료' 탭·빈 구역은 중간에 return 해서, 예전엔 저장한 뒤에도
        // 'N개 품목 변경사항 대기 중' 과 저장 버튼이 그대로 남아 있었다 (2026-10-09)
        updateZoneSaveToolbar();
        일감막대그리기();
        const allItems = [...(currentDetailData.masterItems || [])];
        const activeItems = currentDetailData.activeItems || []; // 이미 현장에 개설 완료된 품목들
        const tasks = currentDetailData.tasks || [];
        const workers = currentDetailData.workers || [];
        try { 찍기판그리기(workers); } catch (e) { console.error('찍기판', e); }

        // 구역 탭은 실제 등록된 품목들의 구역 값 기준으로 동적으로 만듦 (2층/3층 등 새 구역이 나와도
        // 코드 수정 없이 자동으로 탭이 생김). 값이 비어있는 품목만 "기타"로 묶음
        // 뒷정리('한번에' 품목)는 구역과 상관없는 일이라 구역 탭에 섞지 않고 🧹 뒷정리 탭에 따로 모은다
        const cleanupItems = allItems.filter(item => item.작업방식 === '한번에');
        const zoneMap = new Map();
        allItems.forEach(item => {
            if (item.작업방식 === '한번에') return;
            const zone = item.구역 || "기타";
            if (!zoneMap.has(zone)) zoneMap.set(zone, []);
            zoneMap.get(zone).push(item);
        });

        const zoneNames = sortZones([...zoneMap.keys()]);

        // 구역 상관없이 활성화됐지만 밑작업+시공이 둘 다 안 끝난 품목만 모음 - "미완료" 탭용
        const incompleteEntries = [];
        allItems.forEach(item => {
            // 뒷정리는 매일 새로 하는 일이라 '미완료' 에 넣으면 현장이 끝날 때까지 안 빠진다 - 🧹 탭에서 본다
            if (item.작업방식 === '한번에') return;
            const zone = item.구역 || "기타";
            const isActive = activeItems.includes(item.품목명);
            if (!isActive) return;
            const task = tasks.find(t => t.fields.시공품목 === item.품목명);
            if (!task) return;
            // 파손 비포는 찍었는데 애프터가 아직 없으면(순서상 개수가 안 맞으면), 밑작업/시공이 다 끝났어도 미완료로 취급
            const isValidDamagePhoto = (p) => !!p && p.url && !p.url.includes('1x1.png');
            const damageBeforeCount = (task.fields.파손비포사진 || []).filter(isValidDamagePhoto).length;
            const damageAfterCount = (task.fields.파손애프터사진 || []).filter(isValidDamagePhoto).length;
            const hasUnpairedDamagePhoto = damageBeforeCount > damageAfterCount;
            const isFullyCompleted = !!(task.fields.밑작업완료 && task.fields.시공완료) && !hasUnpairedDamagePhoto;
            if (!isFullyCompleted) incompleteEntries.push({ item, task, zone });
        });

        const cleanupTabOk = activeZoneTab === CLEANUP_TAB && cleanupItems.length > 0;
        if (!activeZoneTab || (activeZoneTab !== INCOMPLETE_TAB && !cleanupTabOk && !zoneMap.has(activeZoneTab))) {
            activeZoneTab = zoneNames[0] || (cleanupItems.length ? CLEANUP_TAB : null);
        }
        // 미완료 탭을 보다가 마지막 미완료 항목까지 끝내면 자동으로 첫 구역 탭으로 돌아감
        if (activeZoneTab === INCOMPLETE_TAB && incompleteEntries.length === 0) {
            activeZoneTab = zoneNames[0] || null;
        }

        zoneAssignTabs.innerHTML = "";

        if (incompleteEntries.length > 0) {
            const incompleteTab = document.createElement('button');
            incompleteTab.type = 'button';
            incompleteTab.className = `item-category-tab incomplete-tab ${activeZoneTab === INCOMPLETE_TAB ? 'active' : ''}`;
            incompleteTab.textContent = `⚠️ 미완료 (${incompleteEntries.length})`;
            incompleteTab.addEventListener('click', () => {
                activeZoneTab = INCOMPLETE_TAB;
                renderZoneAssignBoard();
            });
            zoneAssignTabs.appendChild(incompleteTab);
        }

        if (cleanupItems.length > 0) {
            // (오늘 끝낸 수 / 켜 둔 수) - 매일 하는 일은 날짜가 바뀌면 다시 0부터
            const 켜진것 = cleanupItems.filter(item => activeItems.includes(item.품목명));
            const 끝낸수 = 켜진것.filter(item => {
                const t = tasks.find(x => x.fields.시공품목 === item.품목명);
                return t && 뒷정리완료(t.fields, item.품목명);
            }).length;
            const cleanupTab = document.createElement('button');
            cleanupTab.type = 'button';
            cleanupTab.className = `item-category-tab cleanup-tab ${activeZoneTab === CLEANUP_TAB ? 'active' : ''}`;
            cleanupTab.textContent = 켜진것.length ? `🧹 현장정리 (${끝낸수}/${켜진것.length})` : `🧹 현장정리 (${cleanupItems.length})`;
            if (zoneHasUnassigned(cleanupItems)) {
                const mark = document.createElement('span');
                mark.className = 'zone-tab-alert'; mark.textContent = '!';
                mark.title = '담당자 미지정 품목이 있습니다';
                cleanupTab.appendChild(mark);
            }
            cleanupTab.addEventListener('click', () => {
                activeZoneTab = CLEANUP_TAB;
                renderZoneAssignBoard();
            });
            zoneAssignTabs.appendChild(cleanupTab);
        }

        zoneNames.forEach(zone => {
            const tab = document.createElement('button');
            tab.type = 'button';
            tab.className = `item-category-tab ${zone === activeZoneTab ? 'active' : ''}`;
            // 괄호 안 숫자는 '이 구역에서 켜 둔(시공할) 품목 수' (2026-10-18).
            // 예전엔 구역에 등록된 전체 품목 수라 30개처럼 늘 같은 수가 떠서 쓸모가 없었다.
            // 저장 전 체크한 것도 바로 세어준다 (getEffectiveActive 가 대기 중 변경을 함께 본다)
            const zoneItems = zoneMap.get(zone);
            const 켜진수 = zoneItems.filter(it => getEffectiveActive(it.품목명)).length;
            tab.textContent = `${zone} (${켜진수})`;
            tab.title = `${zone} — 켜 둔 품목 ${켜진수}개 / 전체 ${zoneItems.length}개`;
            // 켜 놓고 담당자를 안 정한 품목이 있으면 빨간 ❗ (2026-10-15)
            if (zoneHasUnassigned(zoneMap.get(zone))) {
                const mark = document.createElement('span');
                mark.className = 'zone-tab-alert'; mark.textContent = '!';
                mark.title = '담당자 미지정 품목이 있습니다';
                tab.appendChild(mark);
            }
            tab.addEventListener('click', () => {
                activeZoneTab = zone;
                renderZoneAssignBoard();
            });
            zoneAssignTabs.appendChild(tab);
        });

        zoneAssignItemList.innerHTML = "";

        // "미완료" 탭: 구역 구분 없이 미완료 품목만 방 이름 붙여서 나열
        if (activeZoneTab === INCOMPLETE_TAB) {
            zoneItemCountBadge.textContent = `${incompleteEntries.length}개`;
            incompleteEntries.forEach(({ item, task, zone }) => {
                zoneAssignItemList.appendChild(createZoneItemRow(item, true, task, workers, zone));
            });
            return;
        }

        const itemsInZone = [...(activeZoneTab === CLEANUP_TAB ? cleanupItems : (zoneMap.get(activeZoneTab) || []))];
        // 켜져 있는(활성화된) 품목이 위로 모이고, 꺼져있는 품목은 아래로 - 이미 시공할 걸로 골라둔 것부터 눈에 띄게
        // 정렬은 '저장된' 상태로만 한다 - 체크하자마자 위로 튀면 담당자를 고르려고 다시 찾아야 했다.
        // 저장 버튼을 눌러 서버에서 새로 받아오면 그때 위로 올라간다 (2026-10-15)
        const savedActive = (name) => (currentDetailData.activeItems || []).includes(name);
        itemsInZone.sort((a, b) => {
            const aActive = savedActive(a.품목명);
            const bActive = savedActive(b.품목명);
            if (aActive !== bActive) return aActive ? -1 : 1;
            const pA = a.우선순위 !== undefined ? a.우선순위 : 999;
            const pB = b.우선순위 !== undefined ? b.우선순위 : 999;
            if (pA !== pB) return pA - pB;
            return (a.품목명 || "").localeCompare(b.품목명 || "");
        });

        zoneItemCountBadge.textContent = `${itemsInZone.length}개`;

        if (itemsInZone.length === 0) {
            zoneAssignItemList.innerHTML = `<div class="empty-state" style="padding: 20px;">이 구역에 등록된 품목이 없습니다.</div>`;
            return;
        }

        itemsInZone.forEach(item => {
            const isActive = activeItems.includes(item.품목명);
            const task = tasks.find(t => t.fields.시공품목 === item.품목명);
            zoneAssignItemList.appendChild(createZoneItemRow(item, isActive, task, workers));
        });
    }

    function createZoneItemRow(item, isActive, task, workers, zoneLabel) {
        const itemName = item.품목명;
        const fields = task ? task.fields : {};
        const 뒷정리 = item.작업방식 === '한번에';
        const pending = zonePendingChanges.get(itemName) || {};
        const effectiveActive = pending.active !== undefined ? pending.active : isActive;
        const effectivePrep = pending.밑작업 !== undefined ? pending.밑작업 : (fields.밑작업기사 || "");
        const effectiveWrap = pending.시공 !== undefined ? pending.시공 : (fields.시공기사 || "");
        const hasAnyAssignee = 뒷정리 ? !!effectiveWrap : !!(effectivePrep || effectiveWrap);
        const isValidDamagePhotoRow = (p) => !!p && p.url && !p.url.includes('1x1.png');
        const damageBeforeCountRow = (fields.파손비포사진 || []).filter(isValidDamagePhotoRow).length;
        const damageAfterCountRow = (fields.파손애프터사진 || []).filter(isValidDamagePhotoRow).length;
        const isFullyCompleted = 뒷정리
            ? !!(isActive && task && 뒷정리완료(fields, itemName))
            : !!(fields.밑작업완료 && fields.시공완료) && damageBeforeCountRow <= damageAfterCountRow;

        const row = document.createElement('div');
        row.className = `zone-item-row ${isFullyCompleted ? 'completed' : ''} ${zonePendingChanges.has(itemName) ? 'pending' : ''}`;

        const toggleLabel = document.createElement('label');
        toggleLabel.className = 'zone-item-toggle';
        if (hasAnyAssignee) toggleLabel.title = '기사가 배정된 품목은 비활성화할 수 없습니다.';
        const toggleInput = document.createElement('input');
        toggleInput.type = 'checkbox';
        toggleInput.checked = effectiveActive;
        toggleInput.disabled = hasAnyAssignee;
        toggleInput.addEventListener('change', () => {
            setZonePending(itemName, 'active', toggleInput.checked, isActive);
            renderZoneAssignBoard();
        });
        toggleLabel.appendChild(toggleInput);

        const nameSpan = document.createElement('span');
        nameSpan.className = 'zone-item-name';
        nameSpan.textContent = zoneLabel ? `${itemName} · ${zoneLabel}` : itemName;
        if (뒷정리) {
            const modeBadge = document.createElement('span');
            modeBadge.className = 'zone-item-mode-badge';
            modeBadge.textContent = item.반복 === '매일' ? '매일' : '한 번';
            nameSpan.appendChild(modeBadge);
        }

        // 🧾 품목 줄 A안 (11/14 사장님) — 이름 줄 오른쪽에 견적 인건비, 밑작업·시공 칸 위에 그 몫과 지침
        let won = 0, onceItem = 뒷정리;
        try {
            const pl = 일감계획(activeProjectCode);
            if (pl && !pl.loading) { won = Number((pl.v || {})[itemName]) || 0; onceItem = 뒷정리 || (pl.o || []).includes(itemName); }
        } catch (e) { /* 값 없이도 배정은 된다 */ }
        if (zonePendingChanges.has(itemName)) { const t = document.createElement('span'); t.className = 'zone-item-tag pend'; t.textContent = '저장 전'; nameSpan.appendChild(t); }
        else if (isFullyCompleted) { const t = document.createElement('span'); t.className = 'zone-item-tag done'; t.textContent = 뒷정리 && item.반복 === '매일' ? '오늘 완료' : '완료'; nameSpan.appendChild(t); }
        const top = document.createElement('div');
        top.className = 'zone-item-top';
        top.appendChild(toggleLabel);
        top.appendChild(nameSpan);
        if (won) {
            const amt = document.createElement('span');
            amt.className = 'zone-item-amt';
            amt.title = '견적 인건비';
            amt.innerHTML = String(Math.round(won / 1000) / 10) + '<small>만</small>';
            top.appendChild(amt);
        }
        const BOOK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5z"/><path d="M4 20.5A2.5 2.5 0 0 0 6.5 23H20"/></svg>';
        const stages = 뒷정리 ? [['시공', '담당', effectiveWrap, won]]
            : onceItem ? [['밑작업', '밑작업', effectivePrep, 0], ['시공', '시공', effectiveWrap, won]]
            : [['밑작업', '밑작업', effectivePrep, won * 밑몫()], ['시공', '시공', effectiveWrap, won * (1 - 밑몫())]];
        const assignWrap = document.createElement('div');
        assignWrap.className = 'zone-item-stages' + (stages.length === 1 ? ' one' : '');
        const 찍기정보 = { itemName, fields, isActive, effectiveActive, 뒷정리, cur: { 밑작업: effectivePrep, 시공: effectiveWrap } };
        // a2r (11/14 사장님 고름): 칸 안 위에 '밑작업 5만', 아래 기사 이름 + 화살표, 오른쪽 띠 = 지침.
        // 진짜 <select> 를 칸 위에 투명하게 덮어 칸 어디를 눌러도 폰의 고르기 창이 열린다
        stages.forEach(([stage, label, value, part]) => {
            const fld = document.createElement('div');
            fld.className = 'zone-fld' + (value ? '' : ' e');
            const main = document.createElement('div');
            main.className = 'zone-fld-main';
            const cap = document.createElement('div');
            cap.className = 'zone-fld-cap';
            cap.innerHTML = label + (part ? ' <b>' + 만(part) + '</b>' : '');
            const who = document.createElement('div');
            who.className = 'zone-fld-who';
            const nm = document.createElement('span');
            nm.textContent = value || '기사 선택';
            who.appendChild(nm);
            who.insertAdjacentHTML('beforeend', '<svg class="zone-fld-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>');
            // 📅 날 탭에서 다른 날 하는 일 (11/14 사장님: 서영호 2일차 일이 1일차 탭에도 보여 거기서 바꿨더니 안 됨)
            // → 칸에 'N일차' 를 붙이고 흐리게, 누르면 그 날 탭으로 옮겨 그곳에서 바꾸게 한다
            let otherDay = '', otherIdx = -1, otherTxt = '';
            if (일감날 && value && !뒷정리) {
                try {
                    const pl = 일감계획(activeProjectCode);
                    if (pl && !pl.loading) {
                        const dk = 하는날(pl, itemName, stage, value);
                        if (dk && dk !== 일감날) { otherDay = dk; otherIdx = 날목록(pl).findIndex(d => d.k === dk); otherTxt = 날글(pl, dk).split(' ')[0]; }
                    }
                } catch (e) { /* 날 모르면 그대로 */ }
            }
            let sel;
            if (otherDay && otherIdx >= 0) {
                fld.classList.add('other');
                cap.insertAdjacentHTML('beforeend', ' <i class="zone-fld-day">' + otherTxt + '</i>');
                sel = document.createElement('button');
                sel.type = 'button';
                sel.className = 'zone-assign-select zone-fld-go';
                sel.addEventListener('click', () => {
                    window.setLaborDay(otherIdx);
                    showToast(itemName + ' ' + label + '은(는) ' + value + '님 ' + otherTxt + ' 일이에요 — ' + otherTxt + ' 화면으로 옮겼어요. 여기서 바꿔 주세요');
                });
            } else if (찍기.who !== null) {
                // 🖐 찍기 중 — 칸을 누르면 고르기 창 대신 고른 사람으로
                sel = document.createElement('button');
                sel.type = 'button';
                sel.className = 'zone-assign-select zone-fld-go';
                sel.addEventListener('click', () => 찍어넣기(찍기정보, stage));   // 누른 칸의 단계로
                fld.classList.add('paint');
            } else {
                sel = createZoneAssignSelect(itemName, stage, value, effectiveActive, fields, workers, isActive, 뒷정리 ? '담당' : '기사 선택');
            }
            if (value && 기사색(value)) fld.classList.add(기사색(value));
            sel.setAttribute('aria-label', itemName + ' ' + label + ' 기사' + (otherTxt ? ' (' + otherTxt + ' 일)' : ''));
            if (sel.disabled) fld.classList.add('dis');
            main.appendChild(cap); main.appendChild(who); main.appendChild(sel);
            const g = createGuidelineStageBtn(itemName, stage, task, '지침');
            g.className = 'zone-fld-g';
            g.setAttribute('aria-label', itemName + ' ' + stage + ' 지침');
            g.innerHTML = BOOK;
            fld.appendChild(main); fld.appendChild(g);
            assignWrap.appendChild(fld);
        });

        row.classList.add('v2');
        if (찍기.who !== null) {
            row.classList.add('painting');
            nameSpan.addEventListener('click', () => 찍어넣기(찍기정보));
        }
        row.appendChild(top);
        row.appendChild(assignWrap);
        // 측정 대상 기사(⏱)에게 밑작업이 배정된 품목에만 (2026-10-24 사장님: 윤인재 작업에만)
        if (!뒷정리 && 시간기록품목인가(itemName) && isActive && task && 측정대상인가(effectivePrep)) row.appendChild(createTimeMetaBox(task));

        return row;
    }

    /* ===== 작업시간 기록용 샤시 정보 (2026-10-24 사장님) =====
       팀원 성장(밑작업 시간)을 '1m당 몇 분' 으로 비교하려면 샤시가 단창/이중창/시스템인지, 앞면만/앞뒤인지,
       길이가 몇 m 인지 알아야 한다. 기사앱에는 안 보이고 여기서만 고른다 (누르는 즉시 저장).
       방문견적서가 이어져 있으면 비어 있는 샤시에 견적의 종류·길이를 자동으로 채운다. */
    var 샤시종류들 = ['단창', '이중창', '시스템'];
    var 시공면들 = ['앞면만', '앞뒤'];
    var 샤시크기들 = ['1.5x2.5', '2.5x2.5', '3.5x2.5', '4.5x2.5', '5.5x2.5', '1.5x2', '2.5x2', '3.5x2', '4.5x2', '5.5x2'];
    // '2.2 x 1.8' · '2.2*1.8' · '2.2×1.8' → '2.2x1.8' (못 읽으면 '')
    function 샤시크기글(v) {
        const m = /^\s*(\d+(?:\.\d+)?)\s*[x×X*]\s*(\d+(?:\.\d+)?)\s*$/.exec(String(v || ''));
        return m && +m[1] > 0 && +m[2] > 0 ? (+m[1]) + 'x' + (+m[2]) : '';
    }
    function 샤시크기합(v) { const s = 샤시크기글(v); if (!s) return 0; const [a, b] = s.split('x').map(Number); return Math.round((a + b) * 10) / 10; }
    function 시간기록샤시인가(itemName) { return /샤시/.test(String(itemName || '')); }
    // 측정 대상 기사 — 이 폰(관리자앱)에 기억. 처음엔 윤인재. 현장 시공기사 목록의 ⏱ 로 켜고 끈다
    var 측정대상키 = 'timedWorkers';   // var: 첫 화면(캐시)이 이 줄보다 먼저 그려질 수 있다
    function 측정대상목록() {
        try { const v = JSON.parse(localStorage.getItem(측정대상키) || 'null'); if (Array.isArray(v)) return v; } catch (e) { /* 처음 */ }
        return ['윤인재'];
    }
    function 측정대상인가(name) { const n = String(name || '').replace(/\s+/g, ''); return !!n && 측정대상목록().some(x => String(x).replace(/\s+/g, '') === n); }
    function 측정대상바꾸기(name) {
        const list = 측정대상목록().filter(x => x !== name);
        const on = !측정대상인가(name);
        if (on) list.push(name);
        try { localStorage.setItem(측정대상키, JSON.stringify(list)); } catch (e) { /* 저장 못 해도 이번엔 반영 */ }
        return on;
    }
    // 시간을 재는 품목: 샤시 + 문+틀 (사장님: 가장 많은 두 품목). 문+틀은 1개 단위라 '측정 필요없음' 만 고른다
    function 시간기록품목인가(itemName) { return 시간기록샤시인가(itemName) || /문\+틀/.test(String(itemName || '')); }
    async function 시간정보저장(task, patch) {
        Object.assign(task.fields, patch);
        try {
            const res = await fetchWithTimeout(API_SAVE_URL, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(Object.assign({ type: 'update_time_meta', projectCode: activeProjectCode, recordId: task.id }, patch)),
            });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return true;
        } catch (e) {
            showToast('샤시 정보 저장 실패 — 다시 눌러 주세요 (' + e.message + ')', 'danger');
            return false;
        }
    }
    function createTimeMetaBox(task) {
        const f = task.fields;
        const 샤시 = 시간기록샤시인가(f.시공품목);
        const 제외 = !!f.시간측정제외;
        const box = document.createElement('div');
        box.className = 'zone-time-meta' + (제외 ? ' off' : '') + (샤시 ? '' : ' slim');
        const head = document.createElement('div');
        head.className = 'ztm-head';
        const 빈칸 = 샤시 && (!f.샤시종류 || !f.시공면 || !(f.길이m > 0));
        head.innerHTML = '🔒 시간 기록용' + (샤시 ? ' — 기사앱엔 안 보임' : '') +
            (제외 ? '' : f.시간정보출처 === '견적' ? '<em>견적에서 자동</em>' : 빈칸 ? '<em class="need">골라 주세요</em>' : '');
        // 측정 필요없음 (2026-10-24): 켜면 이 품목은 작업시간 통계에서 빠진다 (남이 도와줬다 등)
        const skip = document.createElement('label');
        skip.className = 'ztm-skip';
        skip.innerHTML = '<input type="checkbox"> 측정 필요없음';
        const sk = skip.querySelector('input');
        sk.checked = 제외;
        skip.addEventListener('click', (e) => e.stopPropagation());
        sk.addEventListener('change', async () => {
            if (await 시간정보저장(task, { 시간측정제외: sk.checked })) box.replaceWith(createTimeMetaBox(task));
            else sk.checked = !sk.checked;
        });
        head.appendChild(skip);
        box.appendChild(head);
        if (!샤시 || 제외) return box;
        const seg = (choices, key) => {
            const wrap = document.createElement('div');
            wrap.className = 'ztm-seg';
            choices.forEach(c => {
                const b = document.createElement('button');
                b.type = 'button';
                b.textContent = c;
                b.className = f[key] === c ? 'on' : '';
                b.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    const v = f[key] === c ? '' : c;   // 다시 누르면 지운다
                    delete f.시간정보출처;
                    if (await 시간정보저장(task, { [key]: v })) box.replaceWith(createTimeMetaBox(task));
                });
                wrap.appendChild(b);
            });
            return wrap;
        };
        box.appendChild(seg(샤시종류들, '샤시종류'));
        box.appendChild(seg(시공면들, '시공면'));
        // 샤시 크기 (2026-10-24 사장님): 자주 쓰는 크기를 드롭다운으로. 1m당 시간은 견적처럼 가로+세로를 길이로 쓴다
        const len = document.createElement('label');
        len.className = 'ztm-len';
        len.appendChild(document.createTextNode('크기 '));
        const sel = document.createElement('select');
        sel.className = 'ztm-size';
        const 지금 = 샤시크기글(f.샤시크기);
        const opts = ['<option value="">— 골라 주세요</option>'];
        if (!지금 && f.길이m > 0) opts.push(`<option value="__len" selected>견적 길이 ${f.길이m}m (가로+세로)</option>`);
        샤시크기들.forEach(v => opts.push(`<option value="${v}"${지금 === v ? ' selected' : ''}>${v.replace('x', ' × ')}</option>`));
        if (지금 && 샤시크기들.indexOf(지금) < 0) opts.push(`<option value="${지금}" selected>${지금.replace('x', ' × ')} (직접)</option>`);
        opts.push('<option value="__custom">직접 입력 (가로x세로)</option>');
        sel.innerHTML = opts.join('');
        sel.addEventListener('click', (e) => e.stopPropagation());
        // 고르기만 해서는 저장하지 않는다 — 오른쪽 [💾 저장] 을 눌러야 저장 (2026-10-24 사장님: 눌러야 안심)
        let 고른값 = 지금;   // 저장 전 고른 크기
        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'ztm-save';
        const 칠하기 = () => {
            const 저장됨 = 고른값 === 지금 && !!지금;
            saveBtn.textContent = 저장됨 ? '✓ 저장됨' : '💾 저장';
            saveBtn.classList.toggle('done', 저장됨);
            saveBtn.disabled = 고른값 === 지금 && !지금;
            mEl.textContent = 고른값 ? `= ${샤시크기합(고른값)}m` : (f.길이m > 0 ? `= ${f.길이m}m` : '');
        };
        sel.addEventListener('change', () => {
            const v = sel.value;
            if (v === '__len') { 고른값 = 지금; 칠하기(); return; }
            if (v === '__custom') {
                const 입력 = prompt('샤시 크기를 가로x세로(m)로 적어 주세요.\n예: 2.2x1.8', 고른값 || '');
                const c = 샤시크기글(입력);
                if (!c) {
                    if (입력 != null && String(입력).trim()) showToast('가로x세로 로 적어 주세요 (예: 2.2x1.8)', 'warning');
                    sel.value = 고른값 && sel.querySelector(`option[value="${고른값}"]`) ? 고른값 : (!지금 && f.길이m > 0 ? '__len' : '');
                    return;
                }
                if (!sel.querySelector(`option[value="${c}"]`)) {
                    const o = document.createElement('option');
                    o.value = c; o.textContent = c.replace('x', ' × ') + ' (직접)';
                    sel.insertBefore(o, sel.querySelector('option[value="__custom"]'));
                }
                sel.value = c;
                고른값 = c;
            } else 고른값 = v;
            칠하기();
        });
        saveBtn.addEventListener('click', async (e) => {
            e.preventDefault(); e.stopPropagation();
            const v = 고른값;
            delete f.시간정보출처;
            const 합 = 샤시크기합(v);
            saveBtn.disabled = true; saveBtn.textContent = '저장 중…';
            const ok = await 시간정보저장(task, { 샤시크기: v, 길이m: 합 || '' });
            if (ok) { box.replaceWith(createTimeMetaBox(task)); showToast(v ? `${f.시공품목} ${v.replace('x', '×')} (길이 ${합}m) 저장했습니다` : `${f.시공품목} 크기를 지웠습니다`); }
            else 칠하기();
        });
        len.appendChild(sel);
        const mEl = document.createElement('small');
        len.appendChild(mEl);
        len.appendChild(saveBtn);
        칠하기();
        box.appendChild(len);
        return box;
    }
    // '샤시1 (샤시(2중창))' · '샤시1 (시스템샤시)' → 이중창 / 시스템 / 단창
    function 견적_샤시종류(품목명) {
        const t = String(품목명 || '');
        if (/2중창|이중창/.test(t)) return '이중창';
        if (/시스템/.test(t)) return '시스템';
        if (/단창/.test(t)) return '단창';
        return '';
    }
    /* 이어 둔 방문견적서에서 샤시 줄을 찾아, 종류·길이가 빈 샤시 작업에 채운다 (이미 적힌 값은 안 건드림).
       현장을 열 때 한 번. 품목 짝짓기는 '견적대로 품목 켜기' 와 같은 규칙(견적_후보) */
    var 견적시간채운현장 = new Set();   // var: 견적코드저장(앞쪽, 초기화 중에도 불림)에서 불러도 되게
    async function 견적으로시간정보채우기(projectCode) {
        const code = 견적코드읽기(projectCode);
        if (!code || 정산코드인가(code) || 견적시간채운현장.has(projectCode + '|' + code)) return;
        const tasks = ((currentDetailData && currentDetailData.tasks) || []).filter(t => 시간기록샤시인가(t.fields.시공품목));
        const 빈 = tasks.filter(t => !t.fields.샤시종류 || !(t.fields.길이m > 0));
        견적시간채운현장.add(projectCode + '|' + code);
        if (!빈.length) return;
        let 견적;
        try {
            const res = await fetchWithTimeout(`${QUOTE_API_URL}?id=${encodeURIComponent(code)}`);
            if (!res.ok) return;
            let j = await res.json();
            if (Array.isArray(j)) j = j[0];
            if (!j || j.error) return;
            견적 = j;
        } catch (e) { return; }
        const 라인들 = 견적.라인들 || [];
        const 방수 = 견적_방수추정(라인들);
        let 채움 = 0;
        for (const t of 빈) {
            const 이름 = t.fields.시공품목;
            const l = 라인들.find(x => {
                const h = 견적_후보(String(x.구역 || '').trim(), String(x.품목명 || '').trim(), 방수);
                return (h.후보 || h.묶음 || []).indexOf(이름) >= 0;
            });
            if (!l) continue;
            const patch = {};
            const 종류 = 견적_샤시종류(l.품목명);
            if (!t.fields.샤시종류 && 종류) patch.샤시종류 = 종류;
            const m = parseFloat(l.수량);
            if (!(t.fields.길이m > 0) && l.단위 === 'm' && m > 0) patch.길이m = m;
            if (!Object.keys(patch).length) continue;
            if (projectCode !== activeProjectCode) return;   // 그사이 다른 현장으로 넘어갔으면 그만
            if (await 시간정보저장(t, patch)) { t.fields.시간정보출처 = '견적'; 채움 += 1; }
        }
        if (채움 && projectCode === activeProjectCode) {
            renderZoneAssignBoard();
            showToast(`견적서에서 샤시 ${채움}개의 종류·길이를 채웠습니다 (시간 기록용)`);
        }
    }

    function createGuidelineStageBtn(itemName, stage, task, label) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'zone-item-guideline-btn';
        btn.textContent = label;
        btn.disabled = !task;
        btn.title = task ? `${stage} 지침 편집` : '먼저 품목을 켜야 지침을 편집할 수 있습니다.';
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            window.openItemStageGuidelineModal(itemName, stage);
        });
        return btn;
    }

    function createZoneAssignSelect(itemName, stage, effectiveValue, effectiveActive, fields, workers, isActive, placeholder) {
        const select = document.createElement('select');
        select.className = 'zone-assign-select';
        // 매일 하는 뒷정리는 날마다 담당이 바뀔 수 있어 끝냈어도 잠그지 않는다
        const isDone = isActive && !is매일(itemName) && !!(stage === '밑작업' ? fields.밑작업완료 : fields.시공완료);
        select.disabled = !effectiveActive || isDone;
        if (isDone) select.classList.add('done');

        let optionsHtml = `<option value="">${placeholder || stage}</option>`;
        workers.forEach(w => {
            optionsHtml += `<option value="${w}">${w}</option>`;
        });
        select.innerHTML = optionsHtml;
        select.value = effectiveValue || "";

        select.addEventListener('change', () => {
            if (!배정바꾸기(itemName, stage, select.value, fields, isActive)) { select.value = effectiveValue || ""; return; }
            try { renderZoneAssignBoard(); } catch (e) { console.error('배정판', e); updateZoneSaveToolbar(); showToast(itemName + ' ' + stage + ' → ' + (select.value || '비움') + ' · [저장]을 눌러 주세요'); }
        });

        return select;
    }
    // 품목 한 단계의 담당을 바꾼다 (저장 전 변경으로). 고르기 칸·🖐 찍기가 같이 쓴다. false = 사장님이 [취소]
    function 배정바꾸기(itemName, stage, value, fields, isActive) {
        const serverValue = isActive ? (fields[stage + '기사'] || "") : "";
        // 🧑‍🔧 기준을 넘으면 묻는다 (11/13) — [취소] 면 원래 사람으로
        // 일감 계산이 어긋나 오류가 나도 배정은 막지 않는다 (11/14 영남 김정헌 배정 안 됨)
        let ok = true;
        try { ok = 일감경고통과(itemName, stage, value); } catch (e) { console.error('일감경고', e); }
        if (!ok) return false;
        setZonePending(itemName, stage, value, serverValue);
        // 📅 날 탭을 연 채로 여러 날 나오는 기사를 배정하면 그날 하는 일로 (11/13 A안)
        try { if (일감날 && value) { const pl = 일감계획(activeProjectCode); if (pl && !pl.loading) {
            const mine = 나오는날(pl, value);
            if (mine.length > 1 && mine.indexOf(일감날) >= 0) 하는날저장(itemName, stage, 일감날);
            else if (mine.length && mine.indexOf(일감날) < 0) showToast(value + '님은 ' + mine.map(k => 날글(pl, k).split(' ')[0]).join('·') + '에 나와요 — 그날 일로 들어가요. [저장]을 눌러 주세요');
        } } } catch (e) { console.error('하는날', e); }
        return true;
    }

    /* 🖐 찍기 배정 (2026-12-07 사장님 A안: 품목마다 드롭다운이 불편) — 아래 고정 칸에서 밑작업/시공/둘 다 와 사람을 고르고
       품목 카드를 누르면 그 사람으로. 같은 사람이 이미 있으면 해제. 사람을 안 고르면 예전처럼 칸을 눌러 고르기 */
    let 찍기 = { who: null, stage: '시공' };   // who: null = 안 찍음, '' = 비우기
    try { const s0 = localStorage.getItem('zonePaintStage'); if (s0 === '밑작업' || s0 === '시공' || s0 === '둘') 찍기.stage = s0; } catch (e) { /* 기본 시공 */ }
    function 기사색(name) {
        const ws = (currentDetailData && currentDetailData.workers) || [];
        const i = ws.indexOf(name);
        return i < 0 ? '' : 'wc' + (i % 8);
    }
    function 찍을단계(뒷정리) { return 뒷정리 ? ['시공'] : ['밑작업', '시공']; }   // 품목 이름을 누르면 둘 다
    function 찍어넣기(c, 칸단계) {
        if (찍기.who === null) return;
        const { itemName, fields, isActive, effectiveActive, 뒷정리, cur } = c;
        const 끝남 = (st) => isActive && !is매일(itemName) && !!(st === '밑작업' ? fields.밑작업완료 : fields.시공완료);
        // 칸을 누르면 그 칸 단계만, 품목 이름을 누르면 밑작업·시공 둘 다
        const 단계들 = 칸단계 && !뒷정리 ? [칸단계] : 찍을단계(뒷정리);
        const stages = 단계들.filter(st => !끝남(st));
        if (!stages.length) { showToast(itemName + ' — 이미 끝난 일이라 바꿀 수 없어요'); return; }
        let who = 찍기.who;
        // 같은 사람을 다시 찍으면 해제
        if (who && stages.every(st => cur[st] === who)) who = '';
        if (who && !effectiveActive) setZonePending(itemName, 'active', true, isActive);   // 꺼진 품목은 켜면서 배정
        const done = [];
        for (const st of stages) {
            if (cur[st] === who) continue;
            if (!배정바꾸기(itemName, st, who, fields, isActive)) break;
            done.push(st);
        }
        renderZoneAssignBoard();
        if (done.length) showToast((who ? '🖐 ' : '✕ ') + itemName + ' ' + done.join('·') + (who ? ' → ' + who : ' 비움') + ' · [저장]을 눌러 주세요');
    }
    window.setZonePaint = function (kind, v) {
        if (kind === 'stage') { 찍기.stage = v; try { localStorage.setItem('zonePaintStage', v); } catch (e) { /* 이번만 */ } }
        else if (kind === 'who') 찍기.who = 찍기.who === v ? null : v;
        else if (kind === 'off') 찍기.who = null;
        renderZoneAssignBoard();
    };
    function 찍기판그리기(workers) {
        let dock = document.getElementById('zonePaintDock');
        const list = document.getElementById('zoneAssignItemList');
        if (!dock && list) { dock = document.createElement('div'); dock.id = 'zonePaintDock'; list.insertAdjacentElement('afterend', dock); }
        if (!dock) return;
        if (!workers.length) { dock.style.display = 'none'; return; }
        dock.style.display = '';
        if (찍기.who && workers.indexOf(찍기.who) < 0) 찍기.who = null;
        let by = {};
        try { const r = 기사일감(null, 일감날); by = (r && r.by) || {}; } catch (e) { by = {}; }
        const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
        const 상태 = (n) => { const w = by[n]; if (!w || !w.pay) return ''; return w.value > w.goal * 1.05 ? '<small class="over">⚠많음</small>' : w.value < w.goal * 0.85 ? '<small>여유</small>' : '<small>알맞음</small>'; };
        const 사람칸 = workers.map((n, i) => '<button type="button" class="zp-p ' + 기사색(n) + (찍기.who === n ? ' on' : '') + '" data-w="' + i + '">' + esc(n) + 상태(n) + '</button>');
        const 비우기칸 = '<button type="button" class="zp-p zp-clear' + (찍기.who === '' ? ' on' : '') + '" data-w="-1">✕ 비우기</button>';
        // 💾 저장 (12/10 사장님): 첫 줄 = 사람 3명 + 오른쪽 저장. 나머지 사람·비우기는 둘째 줄
        const 바뀐수 = zonePendingChanges.size;
        const 저장칸 = '<button type="button" class="zp-save' + (바뀐수 ? ' has' : '') + '" onclick="saveZonePendingChanges()">저장' + (바뀐수 ? ' <b>' + 바뀐수 + '</b>' : '') + '</button>';
        const ppl = '<div class="zp-row1">' + 사람칸.slice(0, 3).join('') + 저장칸 + '</div>' +
            '<div class="zp-row2">' + 사람칸.slice(3).join('') + 비우기칸 + '</div>';
        dock.onclick = (ev) => {
            const b = ev.target.closest('[data-w]'); if (!b) return;
            const i = +b.dataset.w;
            window.setZonePaint('who', i < 0 ? '' : workers[i]);
        };
        const tip = 찍기.who === null ? '사람을 고르고 밑작업·시공 칸을 누르면 바로 배정해요'
            : 찍기.who === '' ? '✕ 비우기 — 누른 칸의 담당을 비워요 (품목 이름은 둘 다)'
            : '🖐 ' + esc(찍기.who) + ' — 밑작업·시공 칸을 누르세요 (품목 이름 = 둘 다, 같은 사람 = 해제)';
        dock.className = 'zone-paint-dock' + (찍기.who !== null ? ' on' : '');
        dock.innerHTML = ppl +
            '<div class="zp-tip"><span>' + tip + '</span>' + (찍기.who !== null ? '<button type="button" onclick="setZonePaint(\'off\')">그만</button>' : '') + '</div>';
    }

    // ===== 품목별 밑작업/시공 지침 편집 모달 (기사 배정 없이도 바로 편집 가능) =====
    // 원래는 업무배정표 카드(기사 배정된 것만 보임)에서만 밑작업/시공 지침을 손볼 수 있었는데,
    // 배정 전에 미리 지침부터 정리해두고 싶다는 요청으로 추가. 품목 배정 매트릭스 행에서 바로 열리고,
    // 업무배정표 카드와 완전히 같은 본문(buildGuidelineStageInnerHtml)을 그대로 재사용해서
    // "다른 카테고리 품목에 적용" 일괄적용까지 카드에서와 동일하게 동작함.
    window.openItemStageGuidelineModal = function(itemName, stage) {
        const task = (currentDetailData.tasks || []).find(t => t.fields.시공품목 === itemName);
        if (!task) {
            showToast('먼저 품목을 켜야 지침을 편집할 수 있습니다.', 'danger');
            return;
        }
        document.getElementById('itemGuidelineModalTitle').textContent = `${stage === '밑작업' ? '🔧' : '🛠'} "${itemName}" (${stage}) 지침 편집`;
        const bodyEl = document.getElementById('itemGuidelineBody');
        bodyEl.innerHTML = `<div class="assignment-card-body" style="display: block; padding-top: 4px;">${buildGuidelineStageInnerHtml(task, stage)}</div>`;
        document.getElementById('itemGuidelineModal').style.display = 'flex';
    };

    window.closeItemGuidelineModal = function() {
        document.getElementById('itemGuidelineModal').style.display = 'none';
    };

    // 구역 안에 '켜져 있는데 담당자가 없는' 단계(아직 안 끝난 것)가 있는지 - 구역 탭 빨간 ❗ 용.
    // 저장 전 변경(켜기·담당 고르기)도 반영한다. 현장정리(한 번에)는 담당 한 명(시공기사 칸)만 본다
    function zoneHasUnassigned(items) {
        const tasks = currentDetailData.tasks || [];
        return (items || []).some(item => {
            const name = item.품목명;
            if (!getEffectiveActive(name)) return false;
            const pending = zonePendingChanges.get(name) || {};
            const f = (tasks.find(t => t.fields.시공품목 === name) || {}).fields || {};
            const stages = item.작업방식 === '한번에' ? ['시공'] : ['밑작업', '시공'];
            return stages.some(stage => {
                const who = pending[stage] !== undefined ? pending[stage] : (f[stage + '기사'] || '');
                const done = stage === '밑작업' ? f.밑작업완료 : f.시공완료;
                return !who && !done;
            });
        });
    }

    // 대기 중인 변경사항까지 반영한 "지금 화면에 보여줄" 활성화 여부 (서버 상태 + 아직 저장 안 한 토글)
    function getEffectiveActive(itemName) {
        const pending = zonePendingChanges.get(itemName);
        const isActiveNow = (currentDetailData.activeItems || []).includes(itemName);
        return (pending && pending.active !== undefined) ? pending.active : isActiveNow;
    }

    // 매트릭스에서 체크/선택한 내용을 임시로만 기록 (서버에는 저장 버튼을 눌러야 반영됨)
    // 원래 서버 상태로 되돌아오면 해당 항목의 대기 기록을 지워서 "N개 대기중" 카운트를 정확히 유지
    function setZonePending(itemName, key, value, baseline) {
        let entry = zonePendingChanges.get(itemName);
        if (value === baseline) {
            if (entry) {
                delete entry[key];
                if (Object.keys(entry).length === 0) zonePendingChanges.delete(itemName);
            }
            return;
        }
        if (!entry) {
            entry = {};
            zonePendingChanges.set(itemName, entry);
        }
        entry[key] = value;
    }

    // 목록 아래(zoneSaveToolbar)와 목록 위(zoneSaveToolbarTop) 두 곳에 저장 툴바를 두어서,
    // 품목이 많아 아래까지 스크롤하지 않아도 바로 저장할 수 있게 함 - 둘 다 항상 같은 상태로 동기화
    function updateZoneSaveToolbar() {
        const n = zonePendingChanges.size;
        [['zoneSaveToolbar', 'zoneSaveCount'], ['zoneSaveToolbarTop', 'zoneSaveCountTop']].forEach(([toolbarId, countId]) => {
            const toolbar = document.getElementById(toolbarId);
            const countEl = document.getElementById(countId);
            if (!toolbar || !countEl) return;
            if (n > 0) {
                toolbar.style.display = 'flex';
                countEl.textContent = `${n}개 품목 변경사항 대기 중`;
            } else {
                toolbar.style.display = 'none';
            }
        });
    }

    window.cancelZonePendingChanges = function() {
        zonePendingChanges.clear();
        renderZoneAssignBoard();
    };

    // 매트릭스에 쌓인 활성화/비활성화 + 기사 배정 변경사항을 한 번에 서버에 반영
    // 🧱 저장 중에 [저장]을 또 누르면 같은 품목이 두 번 만들어졌다 (11/14 영남 11개) — 하나 끝날 때까지 다시 안 받는다
    let zoneSaving = false;
    window.saveZonePendingChanges = async function() {
        if (zoneSaving) { showToast('저장 중이에요 — 잠깐만 기다려 주세요'); return; }
        if (zonePendingChanges.size === 0) return;
        zoneSaving = true;
        try { return await saveZonePendingChangesNow(); } finally { zoneSaving = false; }
    };
    async function saveZonePendingChangesNow() {
        const entries = [...zonePendingChanges.entries()];
        const activeItems = currentDetailData.activeItems || [];
        const tasks = currentDetailData.tasks || [];

        showLoading(`변경사항 ${entries.length}건 저장 중...`);
        try {
            // 1. 활성화/비활성화 처리 (신규 생성된 품목의 레코드 ID 확보)
            const newRecordIds = {};
            for (const [itemName, change] of entries) {
                if (change.active === undefined) continue;
                const serverActive = activeItems.includes(itemName);
                if (change.active === serverActive) continue;

                if (change.active) {
                    const res = await fetchWithTimeout(API_SAVE_URL, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ type: 'toggle_item_create', projectCode: activeProjectCode, itemName: itemName })
                    });
                    if (!res.ok) throw new Error(`${itemName} 활성화 실패`);
                    const data = await res.json().catch(() => null);
                    const rec = Array.isArray(data) ? data[0] : data;
                    if (rec && rec.id) newRecordIds[itemName] = rec.id;
                } else {
                    const res = await fetchWithTimeout(API_SAVE_URL, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ type: 'toggle_item_delete', projectCode: activeProjectCode, itemName: itemName })
                    });
                    if (!res.ok) throw new Error(`${itemName} 제외 실패`);
                }
            }

            // 2. 기사 배정/취소 처리 (신규 활성화된 품목은 방금 받은 레코드 ID 사용)
            //   - 이번에 끈 품목은 레코드가 방금 지워졌으므로 배정 취소를 보내지 않는다
            //     (예전에는 지워진 레코드에 취소를 보내 '없는 레코드' 오류가 나고, 나머지는 다 저장됐는데도
            //      '일부 저장 실패' 가 떠서 배정이 안 된 줄 알았다 - 2026-10-08)
            //   - 하나가 실패해도 나머지는 그대로 보내고, 실패한 품목 이름을 알려준다
            const assignJobs = [];
            const failed = [];
            entries.forEach(([itemName, change]) => {
                if (change.active === false) return;
                const task = tasks.find(t => t.fields.시공품목 === itemName);
                const recordId = newRecordIds[itemName] || (task && task.id);
                const wantsAssign = ['밑작업', '시공'].some(stage => change[stage]);
                if (!recordId) {
                    if (wantsAssign) failed.push(`${itemName} (품목 켜기 확인 안 됨)`);
                    return;
                }

                ['밑작업', '시공'].forEach(stage => {
                    if (change[stage] === undefined) return;
                    const serverValue = task ? (task.fields[stage + '기사'] || "") : "";
                    if (change[stage] === serverValue) return;

                    const body = change[stage]
                        ? { type: 'assign_worker', projectCode: activeProjectCode, recordId: recordId, workerName: change[stage], stage: stage }
                        : { type: 'unassign_worker', projectCode: activeProjectCode, recordId: recordId, stage: stage };
                    assignJobs.push({ label: `${itemName} ${stage}`, run: () => fetchWithTimeout(API_SAVE_URL, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(body)
                    }).then(res => { if (!res.ok) throw new Error('HTTP ' + res.status); }) });
                });
            });
            const results = await Promise.allSettled(assignJobs.map(j => j.run()));
            results.forEach((r, i) => { if (r.status === 'rejected') failed.push(assignJobs[i].label); });

            zonePendingChanges.clear();
            if (failed.length) {
                showToast(`저장 못 한 것: ${failed.join(', ')} — 다시 지정해 주세요. (나머지는 저장됨)`, "danger");
            } else {
                showToast(`${entries.length}개 품목의 변경사항이 저장되었습니다!`);
            }
            await showProjectDetail(activeProjectCode);
        } catch (error) {
            console.error(error);
            showToast(`저장에 실패했습니다: ${error.message} — 다시 확인해 주세요.`, "danger");
            zonePendingChanges.clear();
            await showProjectDetail(activeProjectCode);
        } finally {
            hideLoading();
        }
    }

    // ===== 품목 일괄설정 모달 =====
    // 구역 탭을 하나씩 넘기며 품목을 찾아 켜는 게 번거로워서, 전체 구역을 한 화면에 펼쳐놓고
    // 시공할 품목을 빠르게 체크할 수 있게 함. 체크 상태는 기존 zonePendingChanges에 그대로 쌓여서
    // 매트릭스 화면 하단의 저장 툴바와 완전히 같은 방식으로 동작함(모달 안에서 바로 저장도 가능).
    // 구역이 14개나 되다 보니 한 화면에 다 펼쳐놓으면 찾기 힘들어서, 구역별 탭(색깔 구분)으로 나눠
    // 지금 보고 있는 구역의 품목만 렌더링한다.
    let bulkItemSetupGroups = []; // [{ key, label, items }]
    let bulkItemSetupActiveKey = null;
    let bulkItemSetupMode = 'category'; // 'category' | 'zone' - 문+틀/샤시처럼 종류별로 보는 게 기본, 구역별로도 전환 가능
    const BULK_ITEM_TAB_COLORS = [
        { bg: '#dbeafe', text: '#1e40af' },
        { bg: '#dcfce7', text: '#166534' },
        { bg: '#fef3c7', text: '#92400e' },
        { bg: '#fce7f3', text: '#9d174d' },
        { bg: '#ede9fe', text: '#5b21b6' },
        { bg: '#ffe4e6', text: '#9f1239' },
        { bg: '#cffafe', text: '#155e75' },
        { bg: '#fef9c3', text: '#854d0e' },
        { bg: '#e0e7ff', text: '#3730a3' },
        { bg: '#d1fae5', text: '#065f46' }
    ];

    // 구역별/카테고리별 두 가지 방식으로 품목을 묶음 - 카테고리는 시공품목 마스터의 카테고리 값을 그대로 씀
    // (뒷정리 품목들도 카테고리 값이 "뒷정리"로 들어있어서 별도 처리 없이 자연스럽게 한 탭으로 묶임)
    function buildBulkItemGroups(mode) {
        const allItems = [...(currentDetailData.masterItems || [])];
        if (mode === 'category') {
            const catMap = new Map();
            allItems.forEach(item => {
                const cat = item.카테고리 || '기타';
                if (!catMap.has(cat)) catMap.set(cat, []);
                catMap.get(cat).push(item);
            });
            const catNames = [...catMap.keys()].sort((a, b) => {
                if (a === '기타') return 1;
                if (b === '기타') return -1;
                return catMap.get(b).length - catMap.get(a).length; // 품목 많은 카테고리가 앞으로
            });
            return catNames.map(cat => ({ key: `c:${cat}`, label: cat, items: catMap.get(cat) }));
        }

        const cleanupItems = allItems.filter(item => item.작업방식 === '한번에');
        const zoneMap = new Map();
        allItems.forEach(item => {
            if (item.작업방식 === '한번에') return;
            const zone = item.구역 || '기타';
            if (!zoneMap.has(zone)) zoneMap.set(zone, []);
            zoneMap.get(zone).push(item);
        });
        const zoneNames = sortZones([...zoneMap.keys()]);
        const groups = zoneNames.map(zone => ({ key: `z:${zone}`, label: zone, items: zoneMap.get(zone) }));
        if (cleanupItems.length > 0) groups.push({ key: 'z:__CLEANUP__', label: '🧹 현장정리', items: cleanupItems });
        return groups;
    }

    window.openBulkItemSetupModal = function() {
        bulkItemSetupGroups = buildBulkItemGroups(bulkItemSetupMode);
        bulkItemSetupActiveKey = bulkItemSetupGroups[0] ? bulkItemSetupGroups[0].key : null;

        renderBulkItemSetupModeToggle();
        renderBulkItemSetupTabs();
        renderBulkItemSetupBody();
        updateBulkItemSetupCount();
        document.getElementById('bulkItemSetupModal').style.display = 'flex';
    };

    function renderBulkItemSetupModeToggle() {
        const el = document.getElementById('bulkItemSetupModeToggle');
        if (!el) return;
        el.innerHTML = `
            <button type="button" class="bulk-item-mode-btn ${bulkItemSetupMode === 'category' ? 'active' : ''}" onclick="setBulkItemSetupMode('category')">카테고리별</button>
            <button type="button" class="bulk-item-mode-btn ${bulkItemSetupMode === 'zone' ? 'active' : ''}" onclick="setBulkItemSetupMode('zone')">구역별</button>
        `;
    }

    window.setBulkItemSetupMode = function(mode) {
        if (mode === bulkItemSetupMode) return;
        bulkItemSetupMode = mode;
        bulkItemSetupGroups = buildBulkItemGroups(bulkItemSetupMode);
        bulkItemSetupActiveKey = bulkItemSetupGroups[0] ? bulkItemSetupGroups[0].key : null;
        renderBulkItemSetupModeToggle();
        renderBulkItemSetupTabs();
        renderBulkItemSetupBody();
    };

    function renderBulkItemSetupTabs() {
        const tabsEl = document.getElementById('bulkItemSetupTabs');
        tabsEl.innerHTML = bulkItemSetupGroups.map((g, idx) => {
            const activeCount = g.items.filter(item => getEffectiveActive(item.품목명)).length;
            const color = BULK_ITEM_TAB_COLORS[idx % BULK_ITEM_TAB_COLORS.length];
            const isActive = g.key === bulkItemSetupActiveKey;
            const style = isActive
                ? `background:${color.text}; color:#fff; border-color:${color.text};`
                : `background:${color.bg}; color:${color.text}; border-color:${color.bg};`;
            const safeKey = g.key.replace(/'/g, "\\'");
            return `<button type="button" class="bulk-item-setup-tab" style="${style}" onclick="selectBulkItemSetupTab('${safeKey}')">${g.label} (${activeCount}/${g.items.length})</button>`;
        }).join('');
    }

    window.selectBulkItemSetupTab = function(key) {
        bulkItemSetupActiveKey = key;
        renderBulkItemSetupTabs();
        renderBulkItemSetupBody();
    };

    function renderBulkItemSetupBody() {
        const group = bulkItemSetupGroups.find(g => g.key === bulkItemSetupActiveKey);
        const bodyEl = document.getElementById('bulkItemSetupBody');
        if (!group) {
            bodyEl.innerHTML = '';
            return;
        }
        const tasks = currentDetailData.tasks || [];
        // 여기도 매트릭스와 똑같이 켜진 품목이 위로 모이게 정렬 (저장된 상태 기준 - 체크해도 자리는 그대로, 저장하면 이동)
        const savedActive = (name) => (currentDetailData.activeItems || []).includes(name);
        const sorted = [...group.items].sort((a, b) => {
            const aActive = savedActive(a.품목명);
            const bActive = savedActive(b.품목명);
            if (aActive !== bActive) return aActive ? -1 : 1;
            const pA = a.우선순위 !== undefined ? a.우선순위 : 999;
            const pB = b.우선순위 !== undefined ? b.우선순위 : 999;
            if (pA !== pB) return pA - pB;
            return (a.품목명 || '').localeCompare(b.품목명 || '');
        });
        const rowsHtml = sorted.map(item => {
            const itemName = item.품목명;
            const task = tasks.find(t => t.fields.시공품목 === itemName);
            const fields = task ? task.fields : {};
            const pending = zonePendingChanges.get(itemName) || {};
            const effectiveActive = getEffectiveActive(itemName);
            const 뒷정리 = item.작업방식 === '한번에';
            const effectivePrep = pending.밑작업 !== undefined ? pending.밑작업 : (fields.밑작업기사 || '');
            const effectiveWrap = pending.시공 !== undefined ? pending.시공 : (fields.시공기사 || '');
            const hasAnyAssignee = 뒷정리 ? !!effectiveWrap : !!(effectivePrep || effectiveWrap);
            const safeAttr = itemName.replace(/"/g, '&quot;');
            return `
                <label class="bulk-item-row${hasAnyAssignee ? ' locked' : ''}"${hasAnyAssignee ? ' title="기사가 배정된 품목은 여기서 끌 수 없습니다."' : ''}>
                    <input type="checkbox" class="bulk-item-checkbox" data-item="${safeAttr}" ${effectiveActive ? 'checked' : ''} ${hasAnyAssignee ? 'disabled' : ''}>
                    <span>${itemName}</span>
                </label>
            `;
        }).join('');

        bodyEl.innerHTML = `<div class="bulk-item-zone-rows">${rowsHtml}</div>`;
        bodyEl.querySelectorAll('.bulk-item-checkbox').forEach(cb => {
            cb.addEventListener('change', () => {
                const itemName = cb.dataset.item;
                const isActiveNow = (currentDetailData.activeItems || []).includes(itemName);
                setZonePending(itemName, 'active', cb.checked, isActiveNow);
                renderBulkItemSetupTabs();
                updateBulkItemSetupCount();
                updateZoneSaveToolbar();
            });
        });
    }

    function updateBulkItemSetupCount() {
        const countEl = document.getElementById('bulkItemSetupCount');
        if (!countEl) return;
        const n = zonePendingChanges.size;
        countEl.textContent = n > 0 ? `${n}개 품목 변경사항 대기 중` : '';
    }

    window.closeBulkItemSetupModal = function() {
        document.getElementById('bulkItemSetupModal').style.display = 'none';
    };

    window.saveBulkItemSetup = async function() {
        await window.saveZonePendingChanges();
        window.closeBulkItemSetupModal();
    };

    // 1열: 기사 리스트 그리기
    function renderBoardWorkers() {
        boardWorkerList.innerHTML = "";
        const workers = currentDetailData.workers || [];
        workerCountBadge.textContent = `${workers.length}명`;

        // 이전에 선택했던 기사님이 더 이상 목록에 없으면 선택 해제
        if (activeWorkerName && !workers.includes(activeWorkerName)) {
            activeWorkerName = null;
        }

        workers.forEach((worker, idx) => {
            const card = document.createElement('div');
            card.className = `worker-card ${worker === activeWorkerName ? 'active' : ''}`;
            card.innerHTML = `
                <span class="worker-card-name">${worker}</span>
                <div class="worker-card-toolbar">
                    <button type="button" class="worker-card-move-btn" data-dir="-1" title="위로 이동" ${idx === 0 ? 'disabled' : ''}>▲</button>
                    <button type="button" class="worker-card-move-btn" data-dir="1" title="아래로 이동" ${idx === workers.length - 1 ? 'disabled' : ''}>▼</button>
                    <button type="button" class="worker-card-timed-btn${측정대상인가(worker) ? ' on' : ''}" title="작업시간 측정 대상 (켜면 이 기사의 밑작업 샤시·문+틀에 시간 기록 칸이 나옵니다)">⏱</button>
                    <button type="button" class="worker-card-edit-btn" title="이름 수정">✎</button>
                    <button type="button" class="worker-card-delete-btn" title="삭제">🗑</button>
                </div>
            `;

            card.querySelector('.worker-card-timed-btn').addEventListener('click', (e) => {
                e.stopPropagation();
                const on = 측정대상바꾸기(worker);
                showToast(on ? `⏱ ${worker} — 작업시간 측정 대상` : `${worker} — 측정 대상에서 뺐습니다`);
                renderBoardWorkers();
                renderZoneAssignBoard();
            });

            const editBtn = card.querySelector('.worker-card-edit-btn');
            editBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                renameWorkerPrompt(worker);
            });

            const deleteBtn = card.querySelector('.worker-card-delete-btn');
            deleteBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                deleteWorkerPrompt(worker);
            });

            card.querySelectorAll('.worker-card-move-btn').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (btn.disabled) return;
                    moveWorker(worker, parseInt(btn.dataset.dir, 10));
                });
            });

            // HTML5 드롭존(Drop Zone) 이벤트 연결
            card.addEventListener('dragover', (e) => {
                e.preventDefault();
                card.classList.add('dragover');
            });

            card.addEventListener('dragleave', () => {
                card.classList.remove('dragover');
            });

            card.addEventListener('drop', async (e) => {
                e.preventDefault();
                card.classList.remove('dragover');
                if (draggedData) {
                    await assignWorker(draggedData.recordId, worker, draggedData.stage);
                }
            });

            // 기사님 선택/해제. 선택 상태는 배정 후에도 유지되어 같은 기사님에게 연속 배정 가능
            card.addEventListener('click', () => {
                activeWorkerName = (activeWorkerName === worker) ? null : worker;
                renderBoardWorkers();
                renderBoardAssignments();
            });

            boardWorkerList.appendChild(card);
        });

        renderAssignmentWorkerFilter();
    }

    // 실시간 업무 배정표 제목 옆 기사님 필터 드롭다운 (기사님 카드 클릭과 상태 공유)
    function renderAssignmentWorkerFilter() {
        const select = document.getElementById('assignmentWorkerFilter');
        if (!select) return;
        const workers = currentDetailData.workers || [];

        select.innerHTML = `<option value="">전체보기</option>` +
            workers.map(w => `<option value="${w}">${w}</option>`).join('');
        select.value = activeWorkerName || "";
    }

    // 드롭다운에서 기사님을 선택하면 기사님 카드 선택 상태와 동기화하고 배정표를 필터링
    window.onAssignmentWorkerFilterChange = function() {
        const select = document.getElementById('assignmentWorkerFilter');
        activeWorkerName = select.value || null;
        renderBoardWorkers();
        renderBoardAssignments();
    };


    // 2열: 배정 완료 내역 그리기
    function renderBoardAssignments() {
        boardAssignmentList.innerHTML = "";
        boardAssignmentList.style.paddingBottom = '';
        const tasks = currentDetailData.tasks || [];
        
        // 기사명이 선택되면 실시간 업무 배정표를 자동으로 펼침
        const col = document.querySelector('.assignment-column');
        if (col && activeWorkerName) {
            col.classList.add('open');
        }

        // 1. 기사 필터 검사 (선택된 기사님이 있으면 그 기사님 배정 내역만 표시)
        const filterWorkerName = activeWorkerName;

        // 2. 임시 로컬 캐시를 이용한 순서 정렬 백업 (에어테이블 우선순위 적용 전 과도기 지원)
        const sortOrderKey = `task_sort_order_${activeProjectCode}`;
        const savedOrder = JSON.parse(localStorage.getItem(sortOrderKey) || "[]");
        // 서버에 아직 못 올린 순서가 있으면 그 순서로 보여준다 (저장 실패해도 화면이 되돌아가지 않게)
        const unsentOrder = readUnsentOrder(activeProjectCode);
        
        // 밑작업/시공을 완전히 독립된 카드로 나열 - 같은 품목이어도 각자의 우선순위 필드로 따로 정렬됨
        // (밑작업을 몰아서 하고 시공은 나중에 하는 경우가 많아서, 둘을 묶어서 같이 옮기지 않음)
        const cardEntries = [];
        tasks.forEach(task => {
            const fields = task.fields;

            if (fields.밑작업기사 && (!filterWorkerName || fields.밑작업기사 === filterWorkerName)) {
                const unsentP = unsentOrder[task.id + '|밑작업'];
                const priority = unsentP !== undefined ? unsentP : (fields.작업우선순위 !== undefined ? fields.작업우선순위 : (savedOrder.indexOf(task.id) !== -1 ? savedOrder.indexOf(task.id) : 999));
                cardEntries.push({ task, stage: '밑작업', assignee: fields.밑작업기사, isCompleted: !!fields.밑작업완료, priority });
            }

            if (fields.시공기사 && (!filterWorkerName || fields.시공기사 === filterWorkerName)) {
                const unsentP = unsentOrder[task.id + '|시공'];
                const priority = unsentP !== undefined ? unsentP : (fields.시공우선순위 !== undefined ? fields.시공우선순위 : (fields.작업우선순위 !== undefined ? fields.작업우선순위 : (savedOrder.indexOf(task.id) !== -1 ? savedOrder.indexOf(task.id) : 999)));
                const 뒷정리 = is뒷정리(fields.시공품목);
                const isCompleted = 뒷정리 ? 뒷정리완료(fields, fields.시공품목) : !!fields.시공완료;
                cardEntries.push({ task, stage: '시공', assignee: fields.시공기사, isCompleted, priority, 뒷정리 });
            }
        });

        cardEntries.sort((a, b) => a.priority - b.priority);
        // 현장정리 카드: '현장세팅' 처럼 하루 시작에 하는 일은 맨 앞, 나머지(현장마무리 등)는 하루 끝이라
        // 시공 카드들 아래로 모은다. 기사님 앱과 같은 규칙 (2026-10-08)
        const 정리자리 = (e) => !e.뒷정리 ? 1 : (/세팅/.test(e.task.fields.시공품목 || '') ? 0 : 2);
        cardEntries.sort((a, b) => 정리자리(a) - 정리자리(b));
        cardEntries.sort((a, b) => (a.isCompleted === b.isCompleted) ? 0 : (a.isCompleted ? 1 : -1));

        // 📅 여러 날 나오는 기사 (11/14 사장님: 서영호는 2일 — 그날그날 업무 배분) — 날짜별로 묶고, 카드마다 하는 날 고르기.
        // 품목 배정 화면의 '하는 날'(filmAdminWorkDay)과 같은 값. 날 순서대로 놓여 기사 앱에도 1일차 일이 먼저 보인다
        let pl = null;
        try { pl = 일감계획(activeProjectCode); } catch (e) { pl = null; }
        const myDays = filterWorkerName && pl && !pl.loading ? 나오는날(pl, filterWorkerName) : [];
        let count = 0;
        if (myDays.length > 1) {
            const saved = 하는날모음();
            const items = 일감항목(pl);
            const 값 = (e) => { const it = items.find(x => x.item === e.task.fields.시공품목 && x.stage === e.stage && x.who === filterWorkerName); return it ? it.won : 0; };
            cardEntries.forEach(e => { e.day = 하는날(pl, e.task.fields.시공품목, e.stage, filterWorkerName, saved); e.won = 값(e); if (!e.day && e.isCompleted) e.day = '_done'; });
            const groups = [''].concat(myDays, ['_done']);
            // 날 탭 (11/14 사장님: 1일차·2일차로 바로 이동) → 12/5 사장님: 위아래로 내려가면 불편 — 탭을 누르면 그날 일만 보인다.
            // 카드는 모두 그려 두고 다른 날은 숨긴다 (서버로 보내는 카드 순서·날 번호가 화면 순서를 쓰기 때문)
            const tabs = document.createElement('div');
            tabs.className = 'board-day-tabs as-tabs';
            const undN = cardEntries.filter(e => !e.day).length;
            let 탭 = '';
            try { 탭 = localStorage.getItem('boardDayTab') || ''; } catch (er) { 탭 = ''; }
            if (!(myDays.indexOf(탭) >= 0 || (탭 === '' && undN))) 탭 = myDays[0];
            tabs.innerHTML = (undN ? '<button type="button" class="und" data-k="">미정<b>' + undN + '</b></button>' : '') +
                myDays.map(k => {
                    const w = ((기사일감(null, k) || { by: {} }).by[filterWorkerName]) || null;
                    const over = w && w.pay && w.value > w.goal * 1.05;
                    const t = 날글(pl, k).split(' ');
                    return '<button type="button" class="' + (over ? 'over' : '') + '" data-k="' + k + '">' + t[0] + (t[1] ? ' <small>' + t[1] + '</small>' : '') +
                        '<span>' + (w && w.pay ? 만(w.value) + ' / ' + 만(w.goal) : cardEntries.filter(e => e.day === k).length + '개') + '</span></button>';
                }).join('');
            const jt = document.querySelector('.board-jump-tabs');
            const jtH = jt && getComputedStyle(jt).position === 'sticky' ? jt.offsetHeight : 0;
            tabs.style.top = 'calc(var(--admin-header-h, 0px) + ' + jtH + 'px)';
            const 날보이기 = (k) => {
                tabs.querySelectorAll('button').forEach(x => x.classList.toggle('on', x.dataset.k === k));
                boardAssignmentList.querySelectorAll('[data-day-group]').forEach(el => { el.hidden = !(el.dataset.dayGroup === k || el.dataset.dayGroup === '_done'); });
            };
            tabs.addEventListener('click', ev => {
                const b = ev.target.closest('button'); if (!b) return;
                try { localStorage.setItem('boardDayTab', b.dataset.k); } catch (er) { /* 이번만 */ }
                날보이기(b.dataset.k);
                // 탭이 화면 위로 지나갔으면 탭 바로 아래로 올려 준다
                const r = tabs.getBoundingClientRect();
                if (r.top < 0 || r.top > window.innerHeight * 0.6) window.scrollTo({ top: tabs.offsetTop - 8, behavior: 'smooth' });
            });
            boardAssignmentList.appendChild(tabs);
            groups.forEach(k => {
                const list = cardEntries.filter(e => e.day === k);
                if ((!k || k === '_done') && !list.length) return;
                const h = document.createElement('div');
                h.className = 'board-day-h' + (k ? '' : ' und');
                h.dataset.k = k;
                h.dataset.dayGroup = k;
                const sum = list.reduce((a, e) => a + e.won, 0);
                if (k === '_done') {
                    h.className = 'board-day-h done';
                    h.innerHTML = '<b>✅ 끝난 일 ' + list.length + '개</b><span>날짜 없이 끝남</span>';
                } else if (k) {
                    const w = ((기사일감(null, k) || { by: {} }).by[filterWorkerName]) || null;
                    const over = w && w.pay && w.value > w.goal * 1.05;
                    h.innerHTML = '<b>📅 ' + 날글(pl, k) + '</b><span class="' + (over ? 'over' : '') + '">' + (w && w.pay ? '맡은 일 ' + 만(w.value) + ' / 기준 ' + 만(w.goal) + (over ? ' ⚠' : '') : list.length + '개') + '</span>';
                } else {
                    h.innerHTML = '<b>📅 날짜 안 정한 일 ' + list.length + '개</b><span>' + (sum ? 만(sum) + ' — ' : '') + '카드마다 하는 날을 골라 주세요</span>';
                }
                boardAssignmentList.appendChild(h);
                if (k && k !== '_done' && !list.length) {
                    const em = document.createElement('div');
                    em.className = 'board-day-empty';
                    em.textContent = '이날 맡은 일이 아직 없어요 — 다른 날 카드에서 하는 날을 이날로 고르세요';
                    em.dataset.dayGroup = k;
                    boardAssignmentList.appendChild(em);
                }
                list.forEach(e => {
                    createAssignmentCard(e.task, e.stage, e.assignee);
                    count++;
                    const card = boardAssignmentList.lastElementChild;
                    if (card) card.dataset.dayGroup = k;
                    const head = card && card.querySelector('.assignment-card-header');
                    if (!head) return;
                    const row = document.createElement('div');
                    row.className = 'board-day-pick';
                    row.innerHTML = '<span>하는 날</span>' + myDays.map((d2, i) => '<button type="button" class="' + (e.day === d2 ? 'on' : '') + '" data-k="' + i + '">' + 날글(pl, d2).split(' ')[0] + '</button>').join('') +
                        (e.won ? '<em>' + 만(e.won) + '</em>' : '');
                    row.addEventListener('click', ev => {
                        const b = ev.target.closest('button'); if (!b) return;
                        ev.stopPropagation();
                        const to = myDays[+b.dataset.k];
                        하는날저장(e.task.fields.시공품목, e.stage, to);
                        renderBoardAssignments();
                        if (to !== e.day) showToast('📅 ' + e.task.fields.시공품목 + ' → ' + 날글(pl, to).split(' ')[0] + '로 옮겼어요');
                        try { 일감막대그리기(); } catch (er) { /* 일감 칸은 다음에 */ }
                    });
                    head.insertAdjacentElement('afterend', row);
                });
            });
            날보이기(탭);
        } else {
            cardEntries.forEach(({ task, stage, assignee }) => {
                createAssignmentCard(task, stage, assignee);
                count++;
            });
        }

        assignedCountBadge.textContent = `${count}개`;
        if (count > 0) scheduleOrderSync();
        if (count === 0) {
            boardAssignmentList.innerHTML = `<div class="drag-placeholder">우측의 품목 카드를 이곳이나 왼쪽 기사 카드 위로 드래그하여 배정하세요.</div>`;
        }
    }
    // 업무배정표 카드 / 품목배정 매트릭스 지침 모달 양쪽에서 공통으로 쓰는 지침 체크리스트+특이사항 본문 HTML.
    // "다른 카테고리 품목에 적용" 버튼과 특이사항 저장 버튼은 본인을 담고 있는 .assignment-card-body를
    // this.closest(...)로 직접 찾아서 넘기므로, 카드/모달 어느 쪽에 그려지든 동일하게 동작함.
    function buildGuidelineStageInnerHtml(task, stage) {
        const fields = task.fields;
        const recordId = task.id;
        const 뒷정리 = stage === '시공' && is뒷정리(fields.시공품목);
        const 매일 = 뒷정리 && is매일(fields.시공품목);

        const itemInfo = currentDetailData.items[fields.시공품목] || { 밑작업지침: "", 시공후점검지침: "" };
        const guidelinesText = stage === '밑작업' ? itemInfo.밑작업지침 : itemInfo.시공후점검지침;

        let bodyHtml = "";
        // 이 단계 몫만 (단계지침 - '[밑작업] …' / '[시공] …', 앞머리 없는 예전 줄은 두 단계 모두)
        const excludedLines = [...단계지침(fields.제외된지침, stage)];
        const importantLines = [...단계지침(fields.중요지침, stage)];
        const siteNoteValue = fields.현장특이사항 || '';
        const siteNoteImportant = !!fields.특이사항중요;

        // 같은 카테고리(문+틀/샤시 등)의 다른 품목에 지침 체크 상태를 일괄 적용하는 버튼용 - 대상이 1개 이상 있을 때만 노출
        const masterItemInfo = (currentDetailData.masterItems || []).find(m => m.품목명 === fields.시공품목);
        const itemCategory = masterItemInfo ? masterItemInfo.카테고리 : '';
        // 인원배정 여부와 무관하게(밑작업만 배정되고 시공은 아직 미배정이어도) 같은 카테고리로 활성화된 품목이면 후보에 포함
        const bulkApplyCandidateCount = (!뒷정리 && itemCategory) ? (currentDetailData.tasks || []).filter(t => {
            if (t.id === recordId) return false;
            const tCat = ((currentDetailData.masterItems || []).find(m => m.품목명 === t.fields.시공품목) || {}).카테고리;
            return tCat === itemCategory;
        }).length : 0;
        const bulkApplyBtnHtml = bulkApplyCandidateCount > 0
            ? `<button type="button" class="bulk-apply-btn" onclick="event.stopPropagation(); openBulkApplyGuidelinesModal('${recordId}', '${stage}', this.closest('.assignment-card-body'))">📋 다른 ${itemCategory} 품목에 적용 (${bulkApplyCandidateCount})</button>`
            : '';

        if (guidelinesText) {
            // 체크박스로 포함/제외를 표시해야 하므로, 이미 제외된 줄도 목록에서 지우지 않고
            // 체크 해제된 상태로 그대로 보여줌 (예전 X버튼 방식은 제외되면 목록에서 사라졌음)
            const linesList = guidelinesText.split('\n').filter(l => l.trim() !== "");
            const existingResults = fields.점검결과 || "";

            bodyHtml += `
                <h4 style="font-size: 11px; margin-bottom: 8px; color: #666;">${뒷정리 ? '📋 할 일' : '💡 현장 품질 지침'} (오른쪽 체크 해제 시 이 현장에서만 제외 - 아래 저장 버튼 눌러야 반영됨)</h4>
                ${bulkApplyBtnHtml}
                <div class="assign-checkbox-list">
            `;

            const guidelineKind = stage === '밑작업' ? '밑작업지침' : '시공지침';
            linesList.forEach(line => {
                const cleanLine = line.trim();
                const isGuidelineActive = !existingResults || existingResults.includes(cleanLine);
                const isIncluded = !excludedLines.includes(cleanLine);
                const isImportant = importantLines.includes(cleanLine);
                const escapedLine = cleanLine.replace(/'/g, "\\'");
                const escapedLineAttr = cleanLine.replace(/"/g, '&quot;');
                const sampleUrl = getSamplePhotoUrl(currentDetailData.samplePhotos, guidelineKind, fields.시공품목, cleanLine);
                const sampleThumbHtml = sampleUrl ? `<img src="${sampleUrl}" class="sample-photo-thumb" title="샘플사진">` : '';

                bodyHtml += `
                    <div class="assign-toggle-item ${isGuidelineActive ? 'active' : ''}">
                        <span onclick="toggleGuidelineItem('${recordId}', '${stage}', '${escapedLine}', ${isGuidelineActive})" style="display:flex; align-items:center; gap:8px; flex:1; cursor:pointer;">
                            <span class="toggle-dot"></span>
                            <span class="toggle-text">${cleanLine}</span>
                        </span>
                        ${sampleThumbHtml}
                        <button type="button" class="guideline-star-btn${isImportant ? ' active' : ''}" data-line="${escapedLineAttr}" title="중요 표시 (기사님 화면에 빨간 글씨+반짝이는 별로 강조됨). 클릭 후 아래 저장 버튼을 눌러야 반영됨" onclick="event.stopPropagation(); this.classList.toggle('active');">⭐</button>
                        <input type="checkbox" class="guideline-include-input" data-line="${escapedLineAttr}" ${isIncluded ? 'checked' : ''} title="체크 해제 후 아래 저장 버튼을 누르면 이 현장에서만 이 지침 제외" onclick="event.stopPropagation();">
                    </div>
                `;
            });

            bodyHtml += `</div>`;
        }

        if (뒷정리) bodyHtml += 뒷정리기록Html(fields, 매일);

        bodyHtml += `
            <div class="site-note-box" style="margin-top: 14px;">
                <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px;">
                    <h4 style="font-size: 11px; color: #666; margin: 0;">📝 이 현장의 이 품목만의 특이사항 (작업자에게 체크 항목으로 노출됨)</h4>
                    <button type="button" class="guideline-star-btn site-note-star-btn${siteNoteImportant ? ' active' : ''}" title="중요 표시 (기사님 화면에 빨간 글씨+반짝이는 별로 강조됨). 클릭 후 아래 저장 버튼을 눌러야 반영됨" onclick="event.stopPropagation(); this.classList.toggle('active');">⭐</button>
                </div>
                <textarea class="site-note-textarea" rows="2" placeholder="예: 이 문틀은 이미 파손 이력 있음, 더 조심히 다뤄주세요" style="width: 100%; padding: 8px 10px; font-size: 13px; font-weight: 600; border: 1.5px solid var(--border-color); border-radius: 8px; resize: vertical; box-sizing: border-box;">${siteNoteValue}</textarea>
                <button type="button" onclick="saveSiteNote('${recordId}', '${stage}', this.closest('.assignment-card-body'))" style="margin-top: 6px; padding: 6px 14px; font-size: 12.5px; font-weight: 800; background: var(--primary-blue); color: white; border: none; border-radius: 8px; cursor: pointer;">지침/특이사항 저장</button>
            </div>
        `;

        return bodyHtml;
    }

    function createAssignmentCard(task, stage, assigneeName) {
        const fields = task.fields;
        const recordId = task.id;
        const 뒷정리 = stage === '시공' && is뒷정리(fields.시공품목);
        const 매일 = 뒷정리 && is매일(fields.시공품목);
        const isCompleted = 뒷정리 ? 뒷정리완료(fields, fields.시공품목) : !!(stage === '밑작업' ? fields.밑작업완료 : fields.시공완료);
        const stageLabel = 뒷정리 ? (매일 ? '🧹 현장정리·매일' : '🧹 현장정리') : stage;

        const card = document.createElement('div');
        card.className = `assignment-card${isCompleted ? ' completed' : ''} ${stage === '밑작업' ? 'stage-prep' : (뒷정리 ? 'stage-cleanup' : 'stage-construction')}`;
        card.dataset.recordId = recordId;
        card.dataset.stage = stage;

        // 상하 우선순위 정렬용 드래그앤드롭 이벤트 리스너 바인딩
        card.draggable = true;
        card.addEventListener('dragstart', (e) => {
            card.classList.add('dragging');
            e.dataTransfer.effectAllowed = 'move';
        });
        card.addEventListener('dragend', () => {
            card.classList.remove('dragging');
        });

        // 1. 헤더 (배정 기사 이름, 작업이름, 완료 상태, 아코디언 ▼ 표시, 순서 이동 ▲▼, 배정 취소 x)
        // 특정 기사님으로 필터링된 상태면 카드마다 이름을 반복 표시할 필요가 없어 배지를 생략함
        const assigneeBadgeHtml = activeWorkerName ? '' : `<span class="assignee-badge">${assigneeName}</span>`;
        const statusText = 매일 ? (isCompleted ? '✅ 오늘 완료' : '오늘 아직') : (isCompleted ? '✅ 완료됨' : '진행중');
        const statusBadgeHtml = `<span class="assignment-status-badge${isCompleted ? ' completed' : ''}">${statusText}</span>`;
        let headerHtml = `
            <div class="assignment-card-header" onclick="toggleAssignmentCardBody(event, this)" style="cursor: pointer;">
                <div style="display: flex; align-items: center; gap: 6px; user-select: none;">
                    ${assigneeBadgeHtml}
                    <span class="assigned-item-name">${fields.시공품목} <span class="stage-word">${stageLabel}</span></span>
                    ${statusBadgeHtml}
                    <span class="toggle-arrow" style="font-size: 11px; color: #888;">▼</span>
                </div>
                <div style="display: flex; align-items: center; gap: 4px;">
                    <span class="release-slot" onclick="event.stopPropagation();"><button class="btn-release" onclick="event.stopPropagation(); releaseAssignment('${recordId}', '${stage}', this)" title="이 기사님 담당에서 빼고, 다른 담당자를 고를 수 있습니다">해제</button></span>
                    <button class="btn-unassign" onclick="event.stopPropagation(); unassignWorker('${recordId}', '${stage}', this)" title="배정 취소 (저장을 눌러야 반영)">×</button>
                </div>
            </div>
        `;

        // 2. 바디 (지침 목록 온오프 제어 - 기본적으로 숨김 처리 display: none;) - 모달과 공용인 buildGuidelineStageInnerHtml 재사용
        let bodyHtml = `<div class="assignment-card-body" style="display: none; padding-top: 10px;">`;
        bodyHtml += buildGuidelineStageInnerHtml(task, stage);
        bodyHtml += `</div>`;

        card.innerHTML = `${headerHtml}${bodyHtml}`;
        boardAssignmentList.appendChild(card);
        applyBoardPending(card);   // 저장 안 한 해제·담당 변경이 있으면 그대로 다시 보여준다

        // ✋ 손잡이(폰에서 끌어 옮기기)는 뺐다 - 순서는 위의 🔢 순서 빠르게 정하기와 ▲▼ 로 정한다 (2026-10-15)
    }

    // 뒷정리 카드 안의 완료 기록(누가 며칠에 했는지)과 올라온 사진
    function 뒷정리기록Html(fields, 매일) {
        const 기록 = 완료기록(fields);
        const 짧게 = (날짜) => { const m = 날짜.match(/^\d{4}-(\d{2})-(\d{2})$/); return m ? `${+m[1]}/${+m[2]}` : 날짜; };
        let 기록Html;
        if (매일) {
            기록Html = 기록.length
                ? 기록.slice(0, 14).map(r => `<span class="cleanup-record-chip${r.날짜 === 오늘날짜() ? ' today' : ''}">${짧게(r.날짜)} ${r.이름}</span>`).join('')
                : `<span class="cleanup-record-empty">아직 완료한 날이 없습니다.</span>`;
        } else {
            기록Html = fields.시공완료 ? `<span class="cleanup-record-chip today">완료됨</span>` : `<span class="cleanup-record-empty">아직 안 했습니다.</span>`;
        }
        const isValid = (p) => !!p && p.url && !p.url.includes('1x1.png') && !(p.filename && p.filename.includes('1x1.png'));
        const photos = (fields.시공후사진 || []).filter(isValid);
        const photosHtml = photos.length
            ? `<div class="cleanup-record-photos">${photos.slice(-12).map(p => `<a href="${p.url}" target="_blank" rel="noopener"><img src="${(p.thumbnails && p.thumbnails.small && p.thumbnails.small.url) || p.url}" alt="현장정리 사진" loading="lazy"></a>`).join('')}</div>`
            : '';
        return `
            <div class="cleanup-record">
                <h4>🧹 ${매일 ? '완료 기록 (최근순)' : '완료 여부'}</h4>
                <div class="cleanup-record-list">${기록Html}</div>
                ${photosHtml}
            </div>
        `;
    }

    // 아코디언 토글 제어 윈도우 글로벌 함수
    window.toggleAssignmentCardBody = function(event, element) {
        if (event.target.classList.contains('btn-unassign') || event.target.closest('.assign-toggle-item')) return;
        const card = element.closest('.assignment-card');
        const body = card.querySelector('.assignment-card-body');
        const arrow = card.querySelector('.toggle-arrow');
        if (body) {
            const isHidden = body.style.display === 'none';
            body.style.display = isHidden ? 'block' : 'none';
            arrow.textContent = isHidden ? '▲' : '▼';
        }
    };

    // 상하 정렬 드래그오버 시 순서 끼워넣기 리스너 추가
    boardAssignmentList.addEventListener('dragover', (e) => {
        e.preventDefault();
        const draggingCard = document.querySelector('.assignment-card.dragging');
        if (!draggingCard) return;
        
        const siblings = [...boardAssignmentList.querySelectorAll('.assignment-card:not(.dragging)')];
        const nextSibling = siblings.find(sibling => {
            const box = sibling.getBoundingClientRect();
            return e.clientY <= box.top + box.height / 2;
        });
        
        boardAssignmentList.insertBefore(draggingCard, nextSibling);
    });

    // 현재 배정표 DOM 순서를 로컬스토리지 + 서버(우선순위 필드)에 저장
    // 밑작업/시공은 서로 독립된 카드라 각자 우선순위(작업우선순위/시공우선순위)를 가짐.
    //
    // (2026-10-08) 예전에는 서버 저장이 실패해도 화면 데이터에 '저장됨' 으로 먼저 적어버려서,
    // 다음 번에 바뀐 것만 보낼 때 실패했던 카드들이 영영 안 올라갔다 - 관리자 화면(이 폰의
    // 로컬 순서)은 맞는데 기사님 화면(서버 값)은 순서가 안 바뀌는 원인이었다.
    // 이제 서버가 받은 뒤에만 '저장됨' 으로 적고, 못 보낸 것은 폰에 모아뒀다가 다음에 같이 보낸다.
    const UNSENT_ORDER_PREFIX = 'task_order_unsent_';
    function readUnsentOrder(projectCode) {
        try { return JSON.parse(localStorage.getItem(UNSENT_ORDER_PREFIX + projectCode) || '{}') || {}; }
        catch (e) { return {}; }
    }
    function writeUnsentOrder(projectCode, map) {
        try {
            if (Object.keys(map).length) localStorage.setItem(UNSENT_ORDER_PREFIX + projectCode, JSON.stringify(map));
            else localStorage.removeItem(UNSENT_ORDER_PREFIX + projectCode);
        } catch (e) { /* 저장 공간 문제는 무시 - 다음 순서 변경 때 다시 보낸다 */ }
    }

    let orderSaving = false;
    async function persistAssignmentOrder(options = {}) {
        const { silent = false } = options;
        // 1. 배정표 내 카드 순서를 DOM 그대로 수집
        const cards = [...boardAssignmentList.querySelectorAll('.assignment-card')];
        const allEntries = 카드순서들(cards);
        const projectCode = activeProjectCode;
        return persistAssignmentOrderEntries(allEntries, projectCode, silent);
    }
    function 카드순서들(cards) {
        // 📅 여러 날 나오는 기사의 카드는 순서에 날을 담는다 (11/14 사장님: 기사 앱도 1일차·2일차 탭) —
        // 1일차 = 1001·1002…, 2일차 = 2001… (현장 일정의 몇째 날). 날을 안 정한 카드·하루만 나오는 기사는 예전처럼 1·2·3…
        let dayPlan = null;
        try { const pl0 = 일감계획(activeProjectCode); if (pl0 && !pl0.loading && 날목록(pl0).length > 1) dayPlan = pl0; } catch (e) { dayPlan = null; }
        const daySaved = dayPlan ? 하는날모음() : null;
        const allEntries = cards.map((c, idx) => {
            let priority = idx + 1;
            if (dayPlan) {
                const t = (currentDetailData.tasks || []).find(x => x.id === c.dataset.recordId);
                const who = t ? (c.dataset.stage === '밑작업' ? t.fields.밑작업기사 : t.fields.시공기사) : '';
                if (who && 나오는날(dayPlan, who).length > 1) {
                    const di = 날목록(dayPlan).findIndex(d => d.k === 하는날(dayPlan, t.fields.시공품목, c.dataset.stage, who, daySaved));
                    if (di >= 0) priority = (di + 1) * 1000 + idx + 1;
                }
            }
            return { id: c.dataset.recordId, stage: c.dataset.stage, priority };
        });
        return allEntries;
    }
    async function persistAssignmentOrderEntries(allEntries, projectCode, silent) {

        // 2. 서버 값과 다른 카드 + 지난번에 못 보낸 카드를 보낸다
        const unsent = readUnsentOrder(projectCode);
        const reorderTasks = allEntries.filter(({ id, stage, priority }) => {
            if (unsent[id + '|' + stage] !== undefined) return true;
            const task = currentDetailData.tasks.find(t => t.id === id);
            if (!task) return true;
            const currentVal = stage === '밑작업' ? task.fields.작업우선순위 : task.fields.시공우선순위;
            return currentVal !== priority;
        });

        // 3. 이 폰의 순서 캐시 (화면을 바로 그 순서로 보여주는 데 쓴다)
        const sortOrderKey = `task_sort_order_${projectCode}`;
        localStorage.setItem(sortOrderKey, JSON.stringify(allEntries.map(e => e.id)));

        if (reorderTasks.length === 0) {
            if (!silent) renderBoardAssignments();
            return true;
        }

        // 보내기 전에 '못 보낸 것' 으로 먼저 적어둔다 - 앱이 꺼지거나 통신이 끊겨도 다음에 다시 보낸다
        reorderTasks.forEach(({ id, stage, priority }) => { unsent[id + '|' + stage] = priority; });
        writeUnsentOrder(projectCode, unsent);

        if (!silent) showLoading("우선순위 순서 저장 중...");
        orderSaving = true;
        let ok = false;
        try {
            const response = await fetchWithTimeout(API_SAVE_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    type: 'reorder_tasks',
                    tasks: reorderTasks
                })
            });
            if (!response.ok) throw new Error("우선순위 순서 저장 실패");
            ok = true;
            // 서버가 받은 것만 '저장됨' 으로 적고, 못 보낸 목록에서 뺀다
            reorderTasks.forEach(({ id, stage, priority }) => {
                const task = currentDetailData.tasks.find(t => t.id === id);
                if (task) {
                    if (stage === '밑작업') task.fields.작업우선순위 = priority;
                    else task.fields.시공우선순위 = priority;
                }
            });
            const left = readUnsentOrder(projectCode);
            reorderTasks.forEach(({ id, stage, priority }) => {
                if (left[id + '|' + stage] === priority) delete left[id + '|' + stage];
            });
            writeUnsentOrder(projectCode, left);
            if (!silent) showToast("작업 우선순위 순서가 정상 저장되었습니다.");
        } catch (error) {
            console.warn(error);
            if (!silent) showToast("서버 저장에 실패했습니다. 이 폰에만 반영됐고, 다음에 화면을 열 때 다시 보냅니다.", "danger");
        } finally {
            orderSaving = false;
            if (!silent) hideLoading();
            if (activeProjectCode === projectCode) renderBoardAssignments();
        }
        return ok;
    }

    // 배정표를 그린 뒤, 이 폰에서 정한 순서가 서버에 다 안 올라가 있으면 조용히 올린다.
    // - 지난번에 못 보낸 순서가 남아 있을 때
    // - 이 폰의 순서 캐시에는 있는데 서버 우선순위가 비어 있는 카드가 있을 때
    //   (예전 버그로 서버에 안 올라간 순서 - 관리자 화면과 기사님 화면 순서가 달랐다)
    let orderSyncTimer = null;
    let orderSyncFailedAt = 0;   // 조용히 보내다 실패하면 1분은 다시 안 보낸다 (통신 끊긴 곳에서 계속 두드리지 않게)
    function scheduleOrderSync() {
        if (orderSaving || !activeProjectCode || !currentDetailData) return;
        if (Date.now() - orderSyncFailedAt < 60000) return;
        const projectCode = activeProjectCode;
        const unsent = readUnsentOrder(projectCode);
        const savedOrder = JSON.parse(localStorage.getItem(`task_sort_order_${projectCode}`) || "[]");
        const cards = [...boardAssignmentList.querySelectorAll('.assignment-card')];
        const needs = cards.some(c => {
            const id = c.dataset.recordId, stage = c.dataset.stage;
            if (unsent[id + '|' + stage] !== undefined) return true;
            const task = (currentDetailData.tasks || []).find(t => t.id === id);
            if (!task) return false;
            const val = stage === '밑작업' ? task.fields.작업우선순위 : task.fields.시공우선순위;
            return (val === undefined || val === null) && savedOrder.indexOf(id) !== -1;
        });
        // 📅 하는 날을 정했는데 서버 순서 번호에 그 날이 안 담겨 있으면 보낸다 (11/15 사장님: 기사 앱에 1일차·2일차 탭이 안 나옴 —
        // 품목 배정·하는 날 고르기는 이 폰에만 적히고 서버엔 카드 순서를 옮길 때만 갔다)
        let dayNeeds = false;
        if (!needs) {
            try {
                dayNeeds = 카드순서들(cards).some(({ id, stage, priority }) => {
                    const task = (currentDetailData.tasks || []).find(t => t.id === id);
                    if (!task) return false;
                    const val = Number(stage === '밑작업' ? task.fields.작업우선순위 : task.fields.시공우선순위) || 0;
                    return Math.floor(val / 1000) !== Math.floor(priority / 1000);
                });
            } catch (e) { dayNeeds = false; }
        }
        if (!needs && !dayNeeds) return;
        clearTimeout(orderSyncTimer);
        orderSyncTimer = setTimeout(() => {
            if (activeProjectCode !== projectCode) return;
            persistAssignmentOrder({ silent: true }).then(ok => {
                if (!ok) orderSyncFailedAt = Date.now();
                else if (dayNeeds) showToast('📅 기사 앱에 1일차·2일차 날짜를 보냈어요');
            });
        }, 800);
    }

    // 순서 빠르게 정하기 모달 - 드래그가 번거로운 모바일에서, 원하는 순서대로 항목을 탭하면
    // 1,2,3...으로 번호가 매겨지고, 저장 시 그 순서대로 카드가 재배치됨 (탭 안 한 나머지는 기존 순서 유지)
    let orderPickSequence = [];
    // 업무배정표 말고 다른 목록(공지사항 줄)도 같은 창으로 순서를 정한다 (2026-10-14).
    // null 이면 업무배정표 카드, 아니면 { items: [{key, label}], onApply(keys) }
    let orderPickCustom = null;

    // 📅 여러 날 나오는 기사 (11/14 사장님: 서영호 2일 — 순서 정하기에서 날도 나눈다).
    // 위에서 '고르는 날'을 정하고 누르면 그 날 몇 번째로. 저장하면 하는 날(filmAdminWorkDay)도 같이 바뀐다
    let orderPickDays = null, orderPickDay = '', orderPickDayOf = {};
    function 순서카드정보(key) {
        const [rid, stage] = key.split('__');
        const task = (currentDetailData.tasks || []).find(t => t.id === rid);
        return { item: task ? task.fields.시공품목 : '', stage };
    }
    window.openOrderPickModal = function() {
        orderPickCustom = null;
        orderPickSequence = [];
        orderPickDays = null; orderPickDayOf = {};
        try {
            const pl = 일감계획(activeProjectCode);
            const myDays = activeWorkerName && pl && !pl.loading ? 나오는날(pl, activeWorkerName) : [];
            if (myDays.length > 1) { orderPickDays = { pl, keys: myDays, items: 일감항목(pl), saved: 하는날모음() }; orderPickDay = myDays[0]; }
        } catch (e) { orderPickDays = null; }
        renderOrderPickList();
        document.getElementById('orderPickModal').style.display = 'flex';
    };

    window.closeOrderPickModal = function() {
        document.getElementById('orderPickModal').style.display = 'none';
    };

    // 완료된 업무는 순서를 정할 필요가 없으니 목록에서 뺀다. 현장정리는 매일 하는 일이라 완료돼도 남긴다
    function orderPickCards() {
        return [...boardAssignmentList.querySelectorAll('.assignment-card')]
            .filter(c => !c.classList.contains('completed') || c.classList.contains('stage-cleanup'));
    }

    function openOrderPickCustom(items, onApply) {
        orderPickCustom = { items, onApply };
        orderPickSequence = [];
        renderOrderPickList();
        document.getElementById('orderPickModal').style.display = 'flex';
    }

    function renderOrderPickList() {
        const container = document.getElementById('orderPickBody');
        const statusEl = document.getElementById('orderPickStatus');
        if (orderPickCustom) {
            const items = orderPickCustom.items;
            const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            container.innerHTML = items.map(it => {
                const pickIdx = orderPickSequence.indexOf(it.key);
                const picked = pickIdx !== -1;
                return `
                <div class="order-pick-item${picked ? ' picked' : ''}" onclick="toggleOrderPick('${it.key}')">
                    <span class="order-pick-badge">${picked ? (pickIdx + 1) : ''}</span>
                    <span class="order-pick-name">${esc(it.label)}</span>
                </div>`;
            }).join('');
            statusEl.textContent = `${orderPickSequence.length} / ${items.length}개 지정됨`;
            return;
        }
        const cards = orderPickCards();

        if (cards.length === 0) {
            container.innerHTML = `<div class="empty-state">배정된 작업이 없습니다.</div>`;
            statusEl.textContent = '';
            return;
        }

        if (orderPickDays) { renderOrderPickDays(container, statusEl, cards); return; }
        container.innerHTML = cards.map(card => {
            const key = `${card.dataset.recordId}__${card.dataset.stage}`;
            const nameEl = card.querySelector('.assigned-item-name');
            // 밑작업·시공 글자만 바탕색이 있게 카드의 글자 칸(stage-word)을 그대로 가져온다
            const name = nameEl ? nameEl.innerHTML : '(이름없음)';
            const pickIdx = orderPickSequence.indexOf(key);
            const picked = pickIdx !== -1;
            return `
                <div class="order-pick-item${picked ? ' picked' : ''} ${card.dataset.stage === '밑작업' ? 'stage-prep' : (card.classList.contains('stage-cleanup') ? 'stage-cleanup' : 'stage-construction')}" onclick="toggleOrderPick('${key}')">
                    <span class="order-pick-badge">${picked ? (pickIdx + 1) : ''}</span>
                    <span class="order-pick-name">${name}</span>
                </div>
            `;
        }).join('');

        statusEl.textContent = `${orderPickSequence.length} / ${cards.length}개 지정됨`;
    }

    // 날 나누기 모드: 위에 [1일차][2일차] (고르는 날), 항목마다 그 날 안의 번호 + 날 표시
    function 순서날(key) {
        if (orderPickDayOf[key] !== undefined) return orderPickDayOf[key];
        const c = 순서카드정보(key);
        return 하는날(orderPickDays.pl, c.item, c.stage, activeWorkerName, orderPickDays.saved);
    }
    function renderOrderPickDays(container, statusEl, cards) {
        const D = orderPickDays, pl = D.pl;
        const won = (key) => { const c = 순서카드정보(key); const it = D.items.find(x => x.item === c.item && x.stage === c.stage && x.who === activeWorkerName); return it ? it.won : 0; };
        const keys = cards.map(c => `${c.dataset.recordId}__${c.dataset.stage}`);
        const pd = (pl.p || {})[activeWorkerName] || [0, 1], rate = Number(pl.r) >= 0 ? Number(pl.r) : 50;
        const goal = (pd[0] || 0) * 10000 * (1 + rate / 100);
        const tabs = '<div class="op-days">' + D.keys.map((k, i) => {
            const mine = keys.filter(x => 순서날(x) === k), sum = mine.reduce((a, x) => a + won(x), 0);
            const over = goal && sum > goal * 1.05;
            const t = 날글(pl, k).split(' ');
            return '<button type="button" class="' + (orderPickDay === k ? 'on' : '') + (over ? ' over' : '') + '" onclick="setOrderPickDay(' + i + ')">' + t[0] + ' <small>' + (t[1] || '') + '</small>' +
                '<span>' + mine.length + '개 · ' + 만(sum) + (goal ? ' / ' + 만(goal) : '') + '</span></button>';
        }).join('') + '</div><div class="op-days-d">' + 날글(pl, orderPickDay) + '에 할 일을 순서대로 누르세요. 다른 날은 위에서 바꿔요.</div>';
        container.innerHTML = tabs + cards.map(card => {
            const key = `${card.dataset.recordId}__${card.dataset.stage}`;
            const nameEl = card.querySelector('.assigned-item-name');
            const name = nameEl ? nameEl.innerHTML : '(이름없음)';
            const d = 순서날(key), picked = orderPickSequence.indexOf(key) !== -1;
            const n = picked ? orderPickSequence.filter(x => 순서날(x) === d).indexOf(key) + 1 : '';
            const here = d === orderPickDay;
            const dl = d ? 날글(pl, d).split(' ')[0] : '날짜 미정';
            return `
                <div class="order-pick-item${picked && here ? ' picked' : ''}${d && !here ? ' other-day' : ''} ${card.dataset.stage === '밑작업' ? 'stage-prep' : (card.classList.contains('stage-cleanup') ? 'stage-cleanup' : 'stage-construction')}" onclick="toggleOrderPick('${key}')">
                    <span class="order-pick-badge">${picked && here ? n : ''}</span>
                    <span class="order-pick-name">${name}</span>
                    <span class="op-day-tag${d ? '' : ' und'}${here ? ' here' : ''}">${picked && !here ? dl + ' ' + n + '번' : dl}</span>
                    <em class="op-won">${won(key) ? 만(won(key)) : ''}</em>
                </div>`;
        }).join('');
        statusEl.textContent = `${orderPickSequence.length} / ${cards.length}개 지정됨`;
    }
    window.setOrderPickDay = function (i) {
        if (!orderPickDays || !orderPickDays.keys[i]) return;
        orderPickDay = orderPickDays.keys[i];
        renderOrderPickList();
    };
    window.toggleOrderPick = function(key) {
        if (orderPickDays) {
            const i0 = orderPickSequence.indexOf(key);
            if (i0 !== -1 && 순서날(key) === orderPickDay) {   // 같은 날에서 다시 누르면 취소
                orderPickSequence.splice(i0, 1); delete orderPickDayOf[key];
            } else {                                             // 처음이거나 다른 날 것 → 이 날 맨 뒤로
                if (i0 !== -1) orderPickSequence.splice(i0, 1);
                orderPickSequence.push(key); orderPickDayOf[key] = orderPickDay;
            }
            renderOrderPickList();
            return;
        }
        const idx = orderPickSequence.indexOf(key);
        if (idx !== -1) {
            // 이미 찍은 항목을 다시 탭하면 그 항목만 순서 지정 취소 (뒷 번호들이 자동으로 하나씩 당겨짐)
            orderPickSequence.splice(idx, 1);
        } else {
            orderPickSequence.push(key);
        }
        renderOrderPickList();
    };

    window.resetOrderPick = function() {
        orderPickSequence = []; orderPickDayOf = {};
        renderOrderPickList();
    };

    window.applyOrderPick = async function() {
        if (orderPickCustom) {
            // 찍은 순서대로 먼저, 안 찍은 건 원래 순서대로 뒤에
            const keys = [...orderPickSequence];
            orderPickCustom.items.forEach(it => { if (!keys.includes(it.key)) keys.push(it.key); });
            const onApply = orderPickCustom.onApply;
            closeOrderPickModal();
            orderPickCustom = null;
            await onApply(keys);
            return;
        }
        // 📅 날 나누기: 고른 날을 하는 날로 저장하고, 순서는 날 순서 → 그 날 안에서 누른 순서
        if (orderPickDays) {
            const D = orderPickDays;
            Object.keys(orderPickDayOf).forEach(key => { const c = 순서카드정보(key); if (c.item && orderPickDayOf[key]) 하는날저장(c.item, c.stage, orderPickDayOf[key]); });
            const rank = (key) => { const d = 순서날(key); const i = D.keys.indexOf(d); return i < 0 ? -1 : i; };
            orderPickSequence = orderPickSequence.map((k, i) => [k, i]).sort((a, b) => (rank(a[0]) - rank(b[0])) || (a[1] - b[1])).map(x => x[0]);
            orderPickDays = null; orderPickDayOf = {};
            try { 일감막대그리기(); } catch (e) { /* 일감 칸은 다음에 */ }
        }
        const cards = [...boardAssignmentList.querySelectorAll('.assignment-card')];
        const cardsByKey = new Map(cards.map(c => [`${c.dataset.recordId}__${c.dataset.stage}`, c]));

        // 탭한 순서대로 먼저 배치하고, 탭 안 한 나머지는 기존 화면 순서 그대로 뒤에 이어붙임
        // (목록에 안 나온 완료 업무는 맨 뒤)
        const orderedKeys = [...orderPickSequence];
        const shown = new Set(orderPickCards());
        [...cards.filter(c => shown.has(c)), ...cards.filter(c => !shown.has(c))].forEach(c => {
            const key = `${c.dataset.recordId}__${c.dataset.stage}`;
            if (!orderedKeys.includes(key)) orderedKeys.push(key);
        });

        orderedKeys.forEach(key => {
            const card = cardsByKey.get(key);
            if (card) boardAssignmentList.appendChild(card);
        });

        closeOrderPickModal();
        await persistAssignmentOrder();
        // 📅 날짜별로 묶어 보일 때는 카드를 다시 그 날 아래로 (11/14)
        if (boardAssignmentList.querySelector('.board-day-h')) renderBoardAssignments();
    };

    // 드롭 정착 시 최종 순서 갱신 및 서버/로컬스토리지 저장
    boardAssignmentList.addEventListener('drop', async (e) => {
        e.preventDefault();
        const draggingCard = document.querySelector('.assignment-card.dragging');
        if (!draggingCard) return; // 미배정 카드 드롭 등은 건너뜀
        await persistAssignmentOrder();
    });

    // ▲▼ 버튼으로 바로 위/아래 카드와 순서 교체
    // 밑작업/시공은 완전히 독립적으로 움직임 (같은 품목이어도 서로 묶이지 않음)
    window.moveAssignmentCard = async function(recordId, stage, direction) {
        const myCard = boardAssignmentList.querySelector(`.assignment-card[data-record-id="${recordId}"][data-stage="${stage}"]`);
        if (!myCard) return;

        if (direction === 'up') {
            const prev = myCard.previousElementSibling;
            if (!prev) return;
            boardAssignmentList.insertBefore(myCard, prev);
        } else {
            const next = myCard.nextElementSibling;
            if (!next) return;
            boardAssignmentList.insertBefore(next, myCard);
        }

        await persistAssignmentOrder();
    };

    // 기사 배정 실행
    // 배정 요청 1건만 서버로 전송 (로딩/토스트/새로고침은 호출부에서 관리 - 단건/일괄 배정 공용)
    async function postAssignWorker(recordId, workerName, stage) {
        const response = await fetchWithTimeout(API_SAVE_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                type: 'assign_worker',
                projectCode: activeProjectCode,
                recordId: recordId,
                workerName: workerName,
                stage: stage
            })
        });

        if (!response.ok) {
            const errText = await response.text();
            throw new Error(errText || "배정 오류");
        }
    }

    // 드래그 앤 드롭으로 즉시 1건 배정 (기사님 선택 상태는 그대로 유지되어 연속 배정 가능)
    async function assignWorker(recordId, workerName, stage) {
        showLoading(`${workerName} 기사님 배정 중...`);
        try {
            await postAssignWorker(recordId, workerName, stage);
            showToast("업무 배정이 정상적으로 저장되었습니다.");
            // 캐시 데이터 리로드 및 갱신
            await showProjectDetail(activeProjectCode);
        } catch (error) {
            console.error(error);
            showToast(`기사 배정 실패: ${error.message}`, "danger");
        } finally {
            hideLoading();
        }
    }

    // 배정 취소 실행
    /* 업무 해제·배정 취소·담당 바꾸기 (2026-10-15) - 저장 버튼을 누를 때 한꺼번에 서버로 보낸다.
       예전엔 누를 때마다 서버에 보내고 화면을 다시 불러와서 매번 기다려야 했다.
       이제는 화면에만 표시해 두고(점선 카드 + 담당자 고르기 칸), 위의 💾 저장을 누르면 모아서 보내고 한 번만 다시 불러온다.
       - 해제 / ✕ : 이 기사님 담당에서 뺄 예정 → 담당자 고르기 칸(기본 '미지정')
       - 고르기 칸에서 다른 기사님 → 그분에게 넘길 예정
       - ↩ : 그 카드의 예정 취소
       기사님을 바꿔 봐도 예정은 남아 있다(그 카드가 있는 기사님 화면에서 다시 보인다) */
    const boardPending = new Map();   // 'recordId__stage' → { recordId, stage, worker('' = 미지정) }
    const boardKey = (recordId, stage) => `${recordId}__${stage}`;

    function updateBoardSaveBtn() {
        const btn = document.getElementById('boardSaveBtn');
        if (!btn) return;
        const n = boardPending.size;
        btn.textContent = n ? `💾 저장 (${n})` : '💾 저장';
        btn.classList.toggle('has-changes', n > 0);
    }

    function applyBoardPending(card) {
        const key = boardKey(card.dataset.recordId, card.dataset.stage);
        const p = boardPending.get(key);
        const slot = card.querySelector('.release-slot');
        const xBtn = card.querySelector('.btn-unassign');
        if (!p || !slot) return;
        card.classList.add('released');
        const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
        const workers = currentDetailData.workers || [];
        const sel = document.createElement('select');
        sel.className = 'release-select';
        sel.innerHTML = `<option value="">미지정</option>` + workers.map(w => `<option value="${esc(w)}">${esc(w)}</option>`).join('');
        sel.value = p.worker || '';
        sel.onclick = (e) => e.stopPropagation();
        sel.onchange = () => { p.worker = sel.value; updateBoardSaveBtn(); };
        slot.innerHTML = '';
        slot.appendChild(sel);
        if (xBtn) { xBtn.textContent = '↩'; xBtn.title = '되돌리기 (해제 취소)'; xBtn.classList.add('undo'); }
    }

    window.releaseAssignment = function(recordId, stage, btn) {
        const key = boardKey(recordId, stage);
        if (!boardPending.has(key)) boardPending.set(key, { recordId, stage, worker: '' });
        const card = btn.closest('.assignment-card');
        if (card) applyBoardPending(card);
        updateBoardSaveBtn();
    };

    // ✕ : 처음 누르면 해제 예정(해제와 같음), 해제 예정인 카드에서 누르면(↩) 되돌리기
    window.unassignWorker = function(recordId, stage, btn) {
        const key = boardKey(recordId, stage);
        if (boardPending.has(key)) {
            boardPending.delete(key);
            updateBoardSaveBtn();
            renderBoardAssignments();
            return;
        }
        window.releaseAssignment(recordId, stage, btn || boardAssignmentList);
    };

    window.saveBoardPending = async function() {
        if (!activeProjectCode) return;
        const items = [...boardPending.values()];
        if (!items.length) { showToast('바뀐 것이 없습니다.'); return; }
        showLoading(`${items.length}건 저장 중...`);
        try {
            const results = await Promise.allSettled(items.map(p => fetchWithTimeout(API_SAVE_URL, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(p.worker
                    ? { type: 'assign_worker', projectCode: activeProjectCode, recordId: p.recordId, workerName: p.worker, stage: p.stage }
                    : { type: 'unassign_worker', projectCode: activeProjectCode, recordId: p.recordId, stage: p.stage })
            }).then(res => { if (!res.ok) throw new Error('HTTP ' + res.status); })));
            let failed = 0;
            results.forEach((r, i) => {
                if (r.status === 'fulfilled') boardPending.delete(boardKey(items[i].recordId, items[i].stage));
                else failed++;
            });
            updateBoardSaveBtn();
            if (failed) showToast(`${failed}건은 저장하지 못했습니다. 다시 저장을 눌러 주세요.`, 'danger');
            else showToast(`${items.length}건 저장했습니다.`);
            await showProjectDetail(activeProjectCode);
        } catch (error) {
            console.error(error);
            showToast('저장하지 못했습니다. 다시 눌러 주세요.', 'danger');
        } finally {
            hideLoading();
        }
    };
    window.addEventListener('beforeunload', (e) => {
        if (boardPending.size) { e.preventDefault(); e.returnValue = ''; }
    });

    // 개별 지침 온/오프 토글 저장
    window.toggleGuidelineItem = async function(recordId, stage, guidelineLine, currentActive) {
        // 기존 텍스트 저장 형태를 유지하기 위해,
        // 현재 켜져있는 지침과 꺼지는 지침 정보를 취합해서 점검결과 텍스트로 밀어넣어줌
        showLoading("지침 가이드 갱신 중...");
        try {
            const response = await fetchWithTimeout(API_SAVE_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    type: 'toggle_guideline',
                    projectCode: activeProjectCode,
                    recordId: recordId,
                    stage: stage,
                    guideline: guidelineLine,
                    active: !currentActive // 클릭했으므로 반대 상태 전송
                })
            });

            if (!response.ok) throw new Error("지침 업데이트 실패");
            
            showToast("품질 점검지침 가이드가 변경되었습니다.");
            await showProjectDetail(activeProjectCode);
        } catch (error) {
            console.error(error);
            showToast("가이드 변경 저장에 실패했습니다.", "danger");
        } finally {
            hideLoading();
        }
    };

    /* 제외된지침·중요지침은 품목 레코드에 칸이 하나뿐인데, 밑작업과 시공은 따로 켜고 끈다 (2026-10-21).
       줄 앞에 단계를 붙여 저장한다: '[밑작업] 문장' / '[시공] 문장'. 같은 문장이 두 단계에 다 있어도 따로 논다.
       앞머리 없는 줄은 이 방식 전에 저장한 것이라 두 단계 모두에 적용된다(읽을 때). 그 단계를 저장할 때
       새 방식으로 바뀐다 - 다른 단계 지침에도 있는 문장이면 '[다른단계] 문장' 으로 남겨서 그쪽은 그대로다.
       기사님 앱(songil worker/app.js)도 같은 규칙으로 읽는다. 바꿀 때는 둘 다 바꾼다. */
    const 단계머리 = /^\[(밑작업|시공)\]\s*(.*)$/;

    // 칸에서 이 단계에 해당하는 문장들 (Set)
    function 단계지침(텍스트, stage) {
        const out = new Set();
        String(텍스트 || '').split('\n').map(s => s.trim()).filter(Boolean).forEach(line => {
            const m = line.match(단계머리);
            if (m) { if (m[1] === stage) out.add(m[2].trim()); }
            else out.add(line);
        });
        return out;
    }

    /* 이 단계 몫만 바꿔 새 칸 글을 만든다.
       기존텍스트: 지금 저장된 칸 / 고른줄들: 이 단계에서 제외(또는 중요)인 문장 / 다른단계줄들: 다른 단계 지침 문장 전부 */
    function 단계저장(기존텍스트, stage, 고른줄들, 다른단계줄들) {
        const 다른 = stage === '밑작업' ? '시공' : '밑작업';
        const 다른줄 = new Set((다른단계줄들 || []).map(s => String(s).trim()));
        const out = [];
        const 넣기 = (v) => { if (v && !out.includes(v)) out.push(v); };
        String(기존텍스트 || '').split('\n').map(s => s.trim()).filter(Boolean).forEach(line => {
            const m = line.match(단계머리);
            if (m) { if (m[1] === 다른) 넣기(line); return; }       // 다른 단계 줄은 그대로, 이 단계 줄은 새로 쓴다
            if (다른줄.has(line)) 넣기('[' + 다른 + '] ' + line);   // 예전 줄: 다른 단계 몫으로 남긴다
        });
        (고른줄들 || []).forEach(v => { v = String(v).trim(); if (v) 넣기('[' + stage + '] ' + v); });
        return out.join('\n');
    }

    // 품목의 다른 단계 지침 문장들
    function 다른단계지침줄(품목명, stage) {
        const info = (currentDetailData.items || {})[품목명] || {};
        const 글 = stage === '밑작업' ? info.시공후점검지침 : info.밑작업지침;
        return String(글 || '').split('\n').map(s => s.trim()).filter(Boolean);
    }

    // 지침 체크박스(포함/제외) + 특이사항 텍스트를 한 번에 일괄 저장 - 체크박스 클릭마다 서버로 안 보내고
    // 이 버튼을 눌렀을 때만 통신해서 지침이 여러 개여도 지연 없이 빠르게 체크할 수 있게 함
    window.saveSiteNote = async function(recordId, stage, containerEl) {
        const cardBody = containerEl || document.querySelector(`.assignment-card[data-record-id="${recordId}"][data-stage="${stage}"] .assignment-card-body`);
        const textarea = cardBody ? cardBody.querySelector('.site-note-textarea') : null;
        const noteText = textarea ? textarea.value.trim() : "";
        const noteStarBtn = cardBody ? cardBody.querySelector('.site-note-star-btn') : null;
        const noteImportant = noteStarBtn ? noteStarBtn.classList.contains('active') : false;
        const excludedLines = [];
        const importantLines = [];
        if (cardBody) {
            cardBody.querySelectorAll('.guideline-include-input').forEach(input => {
                if (!input.checked) excludedLines.push(input.dataset.line);
            });
            // .site-note-star-btn도 시각적 재사용을 위해 guideline-star-btn 클래스를 같이 쓰지만
            // data-line이 없는 별개 토글(noteImportant)이므로 여기서는 제외
            cardBody.querySelectorAll('.guideline-star-btn.active:not(.site-note-star-btn)').forEach(btn => {
                importantLines.push(btn.dataset.line);
            });
        }
        // 이 단계 몫만 바꾸고 다른 단계(밑작업↔시공)에서 꺼 둔·별표한 지침은 그대로 둔다 (단계저장)
        const task = (currentDetailData.tasks || []).find(t => t.id === recordId);
        const f = (task && task.fields) || {};
        const 다른줄 = 다른단계지침줄(f.시공품목, stage);
        const excludedText = 단계저장(f.제외된지침, stage, excludedLines, 다른줄);
        const importantText = 단계저장(f.중요지침, stage, importantLines, 다른줄);

        showLoading("저장 중...");
        try {
            const response = await fetchWithTimeout(API_SAVE_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    type: 'update_site_note',
                    projectCode: activeProjectCode,
                    recordId: recordId,
                    noteText: noteText,
                    excludedText: excludedText,
                    importantText: importantText,
                    noteImportant: noteImportant
                })
            });

            if (!response.ok) throw new Error("저장 실패");

            showToast("저장되었습니다.");
            await showProjectDetail(activeProjectCode);
            if (containerEl) {
                window.closeItemGuidelineModal(); // 모달에서 저장한 경우: 새로고침으로 내용이 낡아지므로 닫아줌
            } else {
                reopenAssignmentCard(recordId, stage); // 카드에서 저장한 경우: 새로고침으로 접혀버리지 않고 보던 카드 그대로 열어둠
            }
        } catch (error) {
            console.error(error);
            showToast("저장에 실패했습니다.", "danger");
        } finally {
            hideLoading();
        }
    };

    // showProjectDetail()이 전체를 새로 그리면서 카드가 다시 접히므로, 저장 직후 방금 보던 카드를 다시 펼쳐줌
    function reopenAssignmentCard(recordId, stage) {
        const card = document.querySelector(`.assignment-card[data-record-id="${recordId}"][data-stage="${stage}"]`);
        if (!card) return;
        const body = card.querySelector('.assignment-card-body');
        const arrow = card.querySelector('.toggle-arrow');
        if (body) body.style.display = 'block';
        if (arrow) arrow.textContent = '▲';
    }

    // ===== 지침 체크 상태 일괄 적용 (같은 카테고리 품목들에게 한번에 복사) =====
    // 예: "방2문+틀" 밑작업 카드에서 지침 몇 개를 체크 해제한 뒤, 이 버튼으로 같은 "문+틀" 카테고리의
    // 방1문+틀/방3문+틀/... 등 다른 품목에도 그대로 적용 - 하나씩 들어가서 반복 체크할 필요 없게 함.
    let bulkApplySourceState = null; // { recordId, stage, excludedLines, importantLines, noteText, noteImportant }

    window.openBulkApplyGuidelinesModal = function(recordId, stage, sourceEl) {
        const task = currentDetailData.tasks.find(t => t.id === recordId);
        if (!task) return;
        const fields = task.fields;
        const masterItemInfo = (currentDetailData.masterItems || []).find(m => m.품목명 === fields.시공품목);
        const itemCategory = masterItemInfo ? masterItemInfo.카테고리 : '';

        // 지금 화면에 보이는(저장 전일 수도 있는) 체크 상태를 그대로 읽어서 소스로 삼음 (카드에서 열렸으면 DOM에서 찾고, 모달에서 열렸으면 sourceEl로 바로 받음)
        const cardBody = sourceEl || (() => {
            const card = document.querySelector(`.assignment-card[data-record-id="${recordId}"][data-stage="${stage}"]`);
            return card ? card.querySelector('.assignment-card-body') : null;
        })();
        const excludedLines = [];
        const importantLines = [];
        let noteText = fields.현장특이사항 || '';
        let noteImportant = !!fields.특이사항중요;
        if (cardBody) {
            cardBody.querySelectorAll('.guideline-include-input').forEach(input => {
                if (!input.checked) excludedLines.push(input.dataset.line);
            });
            // .site-note-star-btn도 시각적 재사용을 위해 guideline-star-btn 클래스를 같이 쓰지만
            // data-line이 없는 별개 토글(특이사항 중요표시)이므로 여기서는 제외
            cardBody.querySelectorAll('.guideline-star-btn.active:not(.site-note-star-btn)').forEach(btn => {
                importantLines.push(btn.dataset.line);
            });
            const noteTextarea = cardBody.querySelector('.site-note-textarea');
            if (noteTextarea) noteText = noteTextarea.value.trim();
            const noteStarBtn = cardBody.querySelector('.site-note-star-btn');
            if (noteStarBtn) noteImportant = noteStarBtn.classList.contains('active');
        }

        // 인원배정 여부와 무관하게(밑작업만 배정되고 시공은 아직 미배정이어도) 같은 카테고리로 활성화된 품목이면 후보에 포함
        const candidates = (currentDetailData.tasks || []).filter(t => {
            if (t.id === recordId) return false;
            const tCat = ((currentDetailData.masterItems || []).find(m => m.품목명 === t.fields.시공품목) || {}).카테고리;
            return tCat === itemCategory;
        });

        // 지침 체크 상태뿐 아니라 특이사항 텍스트/중요표시도 같이 넘겨서 다른 품목에 그대로 적용할 수 있게 함
        // 대상마다 그 품목의 다른 단계 몫은 남기고 이 단계 몫만 바꿔 넣는다 (applyBulk 에서 단계저장)
        bulkApplySourceState = {
            recordId, stage, excludedLines, importantLines,
            noteText, noteImportant
        };

        document.getElementById('bulkApplyModalTitle').textContent = `📋 "${fields.시공품목}" (${stage}) 지침을 다른 ${itemCategory} 품목에 적용`;

        const listEl = document.getElementById('bulkApplyItemList');
        if (candidates.length === 0) {
            listEl.innerHTML = `<div class="empty-state" style="padding:12px 0;">같은 카테고리(${itemCategory})의 다른 품목이 이 현장에 없습니다.</div>`;
        } else {
            listEl.innerHTML = candidates.map(t => `
                <label class="bulk-apply-item-row">
                    <input type="checkbox" class="bulk-apply-target-check" value="${t.id}">
                    <span>${t.fields.시공품목}</span>
                </label>
            `).join('');
        }

        document.getElementById('bulkApplyModal').style.display = 'flex';
    };

    window.toggleBulkApplyAll = function(checked) {
        document.querySelectorAll('.bulk-apply-target-check').forEach(cb => { cb.checked = checked; });
    };

    window.closeBulkApplyModal = function() {
        document.getElementById('bulkApplyModal').style.display = 'none';
        bulkApplySourceState = null;
    };

    window.confirmBulkApplyGuidelines = async function() {
        if (!bulkApplySourceState) return;
        const targetIds = [...document.querySelectorAll('.bulk-apply-target-check:checked')].map(cb => cb.value);
        if (targetIds.length === 0) {
            showToast('적용할 품목을 선택해 주세요.', 'danger');
            return;
        }
        const { recordId, stage, excludedLines, importantLines, noteText, noteImportant } = bulkApplySourceState;

        showLoading(`적용 중... (0/${targetIds.length})`);
        let done = 0;
        for (const targetId of targetIds) {
            const target = (currentDetailData.tasks || []).find(t => t.id === targetId);
            const tf = (target && target.fields) || {};
            const 다른줄 = 다른단계지침줄(tf.시공품목, stage);
            const excludedText = 단계저장(tf.제외된지침, stage, excludedLines, 다른줄);
            const importantText = 단계저장(tf.중요지침, stage, importantLines, 다른줄);
            try {
                const response = await fetchWithTimeout(API_SAVE_URL, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        type: 'update_site_note',
                        projectCode: activeProjectCode,
                        recordId: targetId,
                        noteText,
                        excludedText,
                        importantText,
                        noteImportant
                    })
                });
                if (!response.ok) throw new Error('실패');
            } catch (e) {
                console.error(e);
            }
            done++;
            showLoading(`적용 중... (${done}/${targetIds.length})`);
        }
        hideLoading();

        window.closeBulkApplyModal();
        showToast(`${done}개 품목에 지침을 적용했습니다.`);
        await showProjectDetail(activeProjectCode);
        const itemGuidelineModalOpen = document.getElementById('itemGuidelineModal').style.display === 'flex';
        if (itemGuidelineModalOpen) {
            window.closeItemGuidelineModal(); // 모달에서 시작한 일괄적용이면 내용이 낡아지므로 닫아줌
        } else {
            reopenAssignmentCard(recordId, stage);
        }
    };

    // 9. 블로그 발행 모달 (일차별 탭 UI)
    function createEmptyDayDraft(dayNumber) {
        const projectName = (currentDetailData && currentDetailData.project && currentDetailData.project.현장명) || "";
        return {
            dayNumber,
            journalId: null,
            published: false,
            title: `${projectName} ${dayNumber}일차`.trim(),
            weather: "",
            feature: "",
            episode: "",
            sceneSaved: [],      // {url, filename} - 이미 저장된 사진 (읽기 전용 표시)
            cleanupSaved: [],
            filmSaved: [],
            scenePending: [],    // File[] - 아직 업로드 안 된, 발행 시 업로드될 사진 (삭제 가능)
            cleanupPending: [],
            filmPending: []
        };
    }

    window.requestBlogPublish = async function() {
        // 발행 화면을 열 때마다 최신 완료 현황을 먼저 새로 불러옴 (새로고침을 깜빡해도 최신 상태 보장)
        await showProjectDetail(activeProjectCode);

        const tasks = currentDetailData.tasks || [];

        // 밑작업 + 시공이 모두 완료된 항목만 표시
        eligibleTasksCache = tasks.filter(t => t.fields.밑작업완료 && t.fields.시공완료);

        dayDrafts = [1, 2, 3, 4, 5].map(createEmptyDayDraft);
        taskAssignment = {};
        taskOrder = {};
        activeDayIndex = 0;

        // 기존에 저장된 (아직 발행 전이거나 이미 발행된) 일지가 있으면 해당 일차 슬롯에 병합
        try {
            const res = await fetchWithTimeout(`${API_JOURNAL_LIST_URL}?projectCode=${encodeURIComponent(activeProjectCode)}`);
            const data = await res.json();
            (Array.isArray(data) ? data : []).forEach(rec => {
                const f = rec.fields ? rec.fields : rec;
                const dayNum = f.일차;
                if (!dayNum) return;
                while (dayDrafts.length < dayNum) {
                    dayDrafts.push(createEmptyDayDraft(dayDrafts.length + 1));
                }
                const idx = dayNum - 1;
                dayDrafts[idx] = {
                    ...dayDrafts[idx],
                    journalId: rec.id,
                    title: f.일지제목 || dayDrafts[idx].title,
                    weather: f.오늘의날씨 || "",
                    feature: f.현장의특징 || "",
                    episode: f.오늘의에피소드 || "",
                    published: !!f.발행완료,
                    sceneSaved: (f.현장사진 || []).filter(a => a.url && !a.url.includes('1x1.png')).map(a => ({ id: a.id, url: a.url, filename: a.filename })),
                    cleanupSaved: (f.정리정돈사진 || []).filter(a => a.url && !a.url.includes('1x1.png')).map(a => ({ id: a.id, url: a.url, filename: a.filename })),
                    filmSaved: (f.필름사진 || []).filter(a => a.url && !a.url.includes('1x1.png')).map(a => ({ id: a.id, url: a.url, filename: a.filename }))
                };

                // 저장된 순서(포함작업목록)를 복원해서, 창을 닫았다 다시 열어도(다른 일차 작업 중에도)
                // "이미 다른 일차에 배정/발행됨" 표시와 글 순서가 그대로 유지되게 함
                (f.포함작업목록 || '').split(',').map(s => s.trim()).filter(Boolean).forEach((taskId, i) => {
                    taskAssignment[taskId] = dayNum;
                    taskOrder[taskId] = i + 1;
                });
            });
        } catch (e) {
            console.error(e);
        }

        renderJournalTabs();
        loadDayDraftIntoForm();
        renderTaskChecklist();

        publishModal.style.display = 'flex';
    };

    window.closePublishModal = function() {
        publishModal.style.display = 'none';
    };

    function renderJournalTabs() {
        journalTabs.innerHTML = "";
        dayDrafts.forEach((draft, idx) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.textContent = `${draft.dayNumber}일차` + (draft.published ? ' ✓' : '');
            btn.style.cssText = `padding:6px 14px; font-size:13px; font-weight:800; border-radius:20px; cursor:pointer; border:1.5px solid var(--border-color); background:${idx === activeDayIndex ? 'var(--primary-blue)' : '#fff'}; color:${idx === activeDayIndex ? '#fff' : 'var(--text-main)'}; opacity:${draft.published ? '0.6' : '1'};`;
            btn.onclick = () => switchDayTab(idx);
            journalTabs.appendChild(btn);
        });
        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.textContent = '+ 일차 추가';
        addBtn.style.cssText = 'padding:6px 14px; font-size:13px; font-weight:800; border-radius:20px; cursor:pointer; border:1.5px dashed var(--border-color); background:#fff; color:#94a3b8;';
        addBtn.onclick = () => {
            dayDrafts.push(createEmptyDayDraft(dayDrafts.length + 1));
            switchDayTab(dayDrafts.length - 1);
        };
        journalTabs.appendChild(addBtn);
    }

    function saveFormIntoCurrentDraft() {
        const d = dayDrafts[activeDayIndex];
        if (!d) return;
        d.title = document.getElementById('journalTitleInput').value;
        d.weather = document.getElementById('journalWeatherInput').value;
        d.feature = document.getElementById('journalFeatureInput').value;
        d.episode = document.getElementById('journalEpisodeInput').value;
    }

    // 현장일지 사진 타일 그리드 렌더링
    // 1) 이미 저장된 사진(삭제 가능, 서버 반영) 2) 아직 업로드 안 된 사진(삭제 가능, 로컬만) 3) "사진 추가" 타일
    function renderJournalPhotoGrid(gridId, kind) {
        const d = dayDrafts[activeDayIndex];
        const savedKey = { scene: 'sceneSaved', cleanup: 'cleanupSaved', film: 'filmSaved' }[kind];
        const pendingKey = { scene: 'scenePending', cleanup: 'cleanupPending', film: 'filmPending' }[kind];
        const saved = d[savedKey];
        const pending = d[pendingKey];
        const grid = document.getElementById(gridId);
        grid.innerHTML = "";

        saved.forEach((photo, idx) => {
            const tile = document.createElement('div');
            tile.className = 'journal-photo-tile has-image';
            tile.innerHTML = `<img src="${photo.url}" class="journal-photo-preview" alt="사진">`;
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'journal-photo-delete';
            delBtn.textContent = '×';
            delBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                deleteSavedJournalPhoto(kind, gridId, idx);
            });
            tile.appendChild(delBtn);
            grid.appendChild(tile);
        });

        pending.forEach((file, idx) => {
            const tile = document.createElement('div');
            tile.className = 'journal-photo-tile has-image';
            const url = URL.createObjectURL(file);
            tile.innerHTML = `<img src="${url}" class="journal-photo-preview" alt="사진">`;
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'journal-photo-delete';
            delBtn.textContent = '×';
            delBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                pending.splice(idx, 1);
                renderJournalPhotoGrid(gridId, kind);
            });
            tile.appendChild(delBtn);
            grid.appendChild(tile);
        });

        const addTile = document.createElement('div');
        addTile.className = 'journal-photo-tile add-tile';
        addTile.innerHTML = `<div class="journal-photo-icon">📷</div><div class="journal-photo-label">사진 추가</div>`;
        addTile.addEventListener('click', () => triggerJournalPhotoPick(kind, gridId));
        grid.appendChild(addTile);
    }

    // 이미 서버(Airtable)에 저장된 현장일지 사진 삭제 - 낙관적으로 먼저 화면에서 지우고,
    // 실패하면 원래대로 복구 + 에러 토스트 (샘플사진 삭제와 동일한 UX 패턴)
    async function deleteSavedJournalPhoto(kind, gridId, idx) {
        if (!confirm('이 사진을 삭제할까요?')) return;
        const d = dayDrafts[activeDayIndex];
        const savedKey = { scene: 'sceneSaved', cleanup: 'cleanupSaved', film: 'filmSaved' }[kind];
        const fieldName = { scene: '현장사진', cleanup: '정리정돈사진', film: '필름사진' }[kind];
        const saved = d[savedKey];
        const removed = saved[idx];
        if (!d.journalId || !removed) return;

        // 남길 사진 중 하나라도 id가 없으면(예전 세션 데이터 등) 그대로 keepAttachmentIds에 넣으면
        // 서버에서 그 사진까지 함께 지워질 수 있어 - 안전하게 새로고침을 유도하고 중단
        const remainingAfterDelete = saved.filter((_, i) => i !== idx);
        if (remainingAfterDelete.some(p => !p.id)) {
            showToast('사진 정보를 다시 불러온 뒤 삭제해 주세요 (새로고침 필요).', 'danger');
            return;
        }

        const backup = saved.slice();
        saved.splice(idx, 1);
        renderJournalPhotoGrid(gridId, kind);

        showLoading('사진 삭제 중...');
        try {
            const res = await fetchWithTimeout(API_JOURNAL_PHOTO_DELETE_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    journalId: d.journalId,
                    fieldName: fieldName,
                    keepAttachmentIds: saved.map(p => p.id)
                })
            });
            if (!res.ok) throw new Error("사진 삭제 실패");
            showToast('사진이 삭제되었습니다.');
        } catch (error) {
            console.error(error);
            d[savedKey] = backup;
            renderJournalPhotoGrid(gridId, kind);
            showToast('사진 삭제에 실패했습니다.', 'danger');
        } finally {
            hideLoading();
        }
    }

    function triggerJournalPhotoPick(kind, gridId) {
        showPhotoSourceSheet((useCamera) => {
            openJournalFileInput(kind, gridId, useCamera);
        });
    }

    // 촬영/앨범 선택 하단 시트 - 기기/안드로이드 버전에 따라 파일 선택창이 카메라 옵션 없이
    // 곧장 사진첩만 뜨는 경우가 있어, 항상 선택지를 명시적으로 보여줘서 모든 기기에서 촬영 가능하게 함
    function showPhotoSourceSheet(onChoice) {
        const old = document.getElementById('journalPhotoSourceSheetOverlay');
        if (old) old.remove();

        const overlay = document.createElement('div');
        overlay.id = 'journalPhotoSourceSheetOverlay';
        overlay.className = 'photo-source-sheet-overlay';
        overlay.innerHTML = `
            <div class="photo-source-sheet">
                <button type="button" class="photo-source-btn" data-source="camera">📷 사진 촬영</button>
                <button type="button" class="photo-source-btn" data-source="gallery">🖼️ 앨범에서 선택</button>
                <button type="button" class="photo-source-btn photo-source-cancel" data-source="cancel">취소</button>
            </div>
        `;

        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) {
                overlay.remove();
                return;
            }
            const btn = e.target.closest('.photo-source-btn');
            if (!btn) return;
            const source = btn.dataset.source;
            overlay.remove();
            if (source === 'camera') onChoice(true);
            else if (source === 'gallery') onChoice(false);
        });

        document.body.appendChild(overlay);
    }

    function openJournalFileInput(kind, gridId, useCamera) {
        const oldInput = document.getElementById('tempJournalFileInput');
        if (oldInput) oldInput.remove();

        const input = document.createElement('input');
        input.type = 'file';
        input.id = 'tempJournalFileInput';
        input.accept = 'image/*';
        if (useCamera) input.capture = 'environment';
        input.style.display = 'none';

        input.addEventListener('change', (e) => {
            const picked = Array.from(e.target.files);
            const d = dayDrafts[activeDayIndex];
            if (!d || picked.length === 0) { input.remove(); return; }
            const pendingKey = { scene: 'scenePending', cleanup: 'cleanupPending', film: 'filmPending' }[kind];
            d[pendingKey] = d[pendingKey].concat(picked);
            renderJournalPhotoGrid(gridId, kind);
            input.remove();
        });

        document.body.appendChild(input);
        input.click();
    }

    function loadDayDraftIntoForm() {
        const d = dayDrafts[activeDayIndex];
        document.getElementById('journalTitleInput').value = d.title;
        document.getElementById('journalWeatherInput').value = d.weather;
        document.getElementById('journalFeatureInput').value = d.feature;
        document.getElementById('journalEpisodeInput').value = d.episode;
        renderJournalPhotoGrid('journalFilmPhotoGrid', 'film');
        renderJournalPhotoGrid('journalScenePhotoGrid', 'scene');
        renderJournalPhotoGrid('journalCleanupPhotoGrid', 'cleanup');
    }

    function switchDayTab(idx) {
        saveFormIntoCurrentDraft();
        activeDayIndex = idx;
        renderJournalTabs();
        loadDayDraftIntoForm();
        renderTaskChecklist();
    }

    // 같은 일차 안에서 taskOrder 값을 1부터 연속되게 다시 매김 (삭제로 생긴 빈 번호 정리)
    function renumberDayOrder(dayNum) {
        const ids = Object.keys(taskAssignment)
            .filter(id => taskAssignment[id] === dayNum)
            .sort((a, b) => (taskOrder[a] || 0) - (taskOrder[b] || 0));
        ids.forEach((id, i) => { taskOrder[id] = i + 1; });
    }

    // 순서 목록에서 위/아래 버튼으로 인접한 항목과 순서를 맞바꿈
    function moveTaskOrder(taskId, dir, dayNum) {
        const ids = Object.keys(taskAssignment)
            .filter(id => taskAssignment[id] === dayNum)
            .sort((a, b) => (taskOrder[a] || 0) - (taskOrder[b] || 0));
        const idx = ids.indexOf(taskId);
        const swapIdx = idx + dir;
        if (idx === -1 || swapIdx < 0 || swapIdx >= ids.length) return;
        const otherId = ids[swapIdx];
        const tmp = taskOrder[taskId];
        taskOrder[taskId] = taskOrder[otherId];
        taskOrder[otherId] = tmp;
        renderTaskChecklist();
    }

    function renderTaskChecklist() {
        publishTaskList.innerHTML = "";
        const currentDay = dayDrafts[activeDayIndex].dayNumber;

        // 1. 글 작성 순서 요약 - 체크된 항목만 순서대로 나열, ▲▼로 순서 조정, ✕로 선택 해제
        const selectedIds = Object.keys(taskAssignment)
            .filter(id => taskAssignment[id] === currentDay)
            .sort((a, b) => (taskOrder[a] || 0) - (taskOrder[b] || 0));

        if (selectedIds.length > 0) {
            const orderBox = document.createElement('div');
            orderBox.className = 'publish-order-box';
            orderBox.innerHTML = `<div class="publish-order-title">📝 글 작성 순서 (${selectedIds.length}개) · ▲▼로 순서 변경</div>`;
            selectedIds.forEach((taskId, i) => {
                const task = eligibleTasksCache.find(t => t.id === taskId);
                if (!task) return;
                const row = document.createElement('div');
                row.className = 'publish-order-row';
                row.innerHTML = `
                    <span class="publish-order-num">${i + 1}</span>
                    <span class="publish-order-name">${task.fields.시공품목}</span>
                    <button type="button" class="publish-order-btn" data-action="up" ${i === 0 ? 'disabled' : ''}>▲</button>
                    <button type="button" class="publish-order-btn" data-action="down" ${i === selectedIds.length - 1 ? 'disabled' : ''}>▼</button>
                    <button type="button" class="publish-order-btn remove" data-action="remove">✕</button>
                `;
                row.querySelector('[data-action="up"]').addEventListener('click', () => moveTaskOrder(taskId, -1, currentDay));
                row.querySelector('[data-action="down"]').addEventListener('click', () => moveTaskOrder(taskId, 1, currentDay));
                row.querySelector('[data-action="remove"]').addEventListener('click', () => {
                    delete taskAssignment[taskId];
                    delete taskOrder[taskId];
                    renumberDayOrder(currentDay);
                    renderTaskChecklist();
                });
                orderBox.appendChild(row);
            });
            publishTaskList.appendChild(orderBox);
        }

        // 2. 전체 품목 체크리스트
        eligibleTasksCache.forEach(task => {
            const fields = task.fields;
            const assignedDay = taskAssignment[task.id];
            const item = document.createElement('div');
            item.className = 'publish-item';
            item.dataset.recordId = task.id;

            if (assignedDay && assignedDay !== currentDay) {
                item.style.opacity = '0.4';
                const otherDraft = dayDrafts.find(d => d.dayNumber === assignedDay);
                const statusText = (otherDraft && otherDraft.published) ? `${assignedDay}일차에 발행됨` : `${assignedDay}일차에 배정됨`;
                item.innerHTML = `
                    <input type="checkbox" disabled style="width: 16px; height: 16px; flex-shrink:0;">
                    <span style="font-size: 14px; font-weight:800; color:var(--text-main); margin-left: 8px;">
                        ${fields.시공품목} (${statusText})
                    </span>
                `;
                publishTaskList.appendChild(item);
                return;
            }

            const isChecked = assignedDay === currentDay;
            item.classList.toggle('checked', isChecked);
            item.innerHTML = `
                <input type="checkbox" ${isChecked ? 'checked' : ''} onclick="event.stopPropagation()" style="width: 16px; height: 16px; flex-shrink:0;">
                <span style="font-size: 14px; font-weight:800; color:var(--text-main); margin-left: 8px;">
                    ${fields.시공품목}
                </span>
                ${isChecked ? `<span class="publish-item-order-badge">${taskOrder[task.id] || ''}</span>` : ''}
            `;

            const chk = item.querySelector('input');
            const applyToggle = () => {
                if (chk.checked) {
                    taskAssignment[task.id] = currentDay;
                    const currentMax = Math.max(0, ...Object.keys(taskAssignment)
                        .filter(id => taskAssignment[id] === currentDay && id !== task.id)
                        .map(id => taskOrder[id] || 0));
                    taskOrder[task.id] = currentMax + 1;
                } else {
                    delete taskAssignment[task.id];
                    delete taskOrder[task.id];
                    renumberDayOrder(currentDay);
                }
                renderTaskChecklist(); // 순서 요약/배지 갱신을 위해 전체 다시 그림
            };
            chk.addEventListener('change', applyToggle);
            item.addEventListener('click', () => {
                chk.checked = !chk.checked;
                applyToggle();
            });

            publishTaskList.appendChild(item);
        });
    }

    // 휴대폰 원본 사진(보통 3~8MB)을 블로그에 쓰기 충분한 해상도로 줄여서 업로드 속도 개선
    // 긴 변 1920px, JPEG 85% 품질 - 화면/블로그에서는 원본과 차이 안 보이면서 용량은 크게 줄어듦
    function resizeImageFile(file, maxDimension = 1920, quality = 0.85) {
        return new Promise((resolve) => {
            const objectUrl = URL.createObjectURL(file);
            const img = new Image();
            img.onload = () => {
                URL.revokeObjectURL(objectUrl);
                let { width, height } = img;
                if (width > maxDimension || height > maxDimension) {
                    if (width > height) {
                        height = Math.round(height * (maxDimension / width));
                        width = maxDimension;
                    } else {
                        width = Math.round(width * (maxDimension / height));
                        height = maxDimension;
                    }
                }
                const canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
                canvas.getContext('2d').drawImage(img, 0, 0, width, height);
                canvas.toBlob((blob) => {
                    if (!blob) { resolve(file); return; }
                    resolve(new File([blob], file.name.replace(/\.\w+$/, '.jpg'), { type: 'image/jpeg' }));
                }, 'image/jpeg', quality);
            };
            img.onerror = () => { URL.revokeObjectURL(objectUrl); resolve(file); };
            img.src = objectUrl;
        });
    }

    // "구분|품목명|텍스트" 키로 샘플사진 URL 조회 (없으면 undefined)
    function getSamplePhotoUrl(map, 구분, 품목명, 텍스트) {
        if (!map) return undefined;
        return map[`${구분}|${품목명 || ''}|${텍스트}`];
    }

    // 지침 한 줄 / 사진슬롯 / 공지 한 줄에 샘플사진을 첨부(신규 등록 또는 교체)
    async function uploadSamplePhoto(구분, 품목명, 텍스트, file) {
        const resizedFile = await resizeImageFile(file);
        const formData = new FormData();
        formData.append('image', resizedFile, resizedFile.name);
        formData.append('구분', 구분);
        formData.append('품목명', 품목명 || '');
        formData.append('텍스트', 텍스트);

        const res = await fetchWithTimeout(API_SAMPLE_PHOTO_URL, {
            method: 'POST',
            body: formData
        }, 40000);
        if (!res.ok) throw new Error("샘플사진 업로드 실패");
    }

    async function deleteSamplePhoto(구분, 품목명, 텍스트) {
        const res = await fetchWithTimeout(API_SAMPLE_PHOTO_DELETE_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ 구분, 품목명: 품목명 || '', 텍스트 })
        }, 25000);
        if (!res.ok) throw new Error("샘플사진 삭제 실패");
    }

    async function uploadSingleJournalPhoto(journalId, file, fieldName) {
        const resizedFile = await resizeImageFile(file);

        // Base64는 원본 대비 전송량이 약 33% 늘어나므로, 사진 업로드(app.js)와 동일하게 바이너리(FormData)로 전송
        const formData = new FormData();
        formData.append('image', resizedFile, resizedFile.name);
        formData.append('journalId', journalId);
        formData.append('fieldName', fieldName);
        formData.append('filename', resizedFile.name);
        formData.append('contentType', resizedFile.type || 'image/jpeg');

        const res = await fetchWithTimeout(API_JOURNAL_PHOTO_URL, {
            method: 'POST',
            body: formData
        }, 40000);
        if (!res.ok) throw new Error("사진 업로드 실패: " + file.name);
        // Airtable uploadAttachment 응답에 그 필드의 최신 첨부파일 전체 목록(각 id 포함)이 들어있음 -
        // 방금 올린 파일을 filename으로 찾아서 attachment id를 확보해둬야 나중에 삭제 시 정확히 지정 가능
        const data = await res.json();
        const attachments = (data.fields && data.fields[fieldName]) || [];
        const matches = attachments.filter(a => a.filename === resizedFile.name);
        const newAttachment = matches[matches.length - 1];
        return {
            id: newAttachment && newAttachment.id,
            url: (newAttachment && newAttachment.url) || undefined,
            filename: resizedFile.name
        };
    }

    // 일지제목/날씨/특징/에피소드를 Airtable에 저장하고, 아직 업로드 안 된 사진들을 업로드.
    // 임시저장과 실제 발행이 공통으로 쓰는 부분 - 이 함수가 끝나면 창을 닫고 다시 들어와도 내용/사진이 남아있음.
    async function persistJournalDayDraft(d) {
        // 이 일차에 체크된 작업들을 관리자가 지정한 순서 그대로 콤마 구분 텍스트로 저장
        // (Notion 발행 시 이 순서대로 품목이 나열됨)
        const orderedTaskIds = Object.keys(taskAssignment)
            .filter(id => taskAssignment[id] === d.dayNumber)
            .sort((a, b) => (taskOrder[a] || 0) - (taskOrder[b] || 0));

        const res = await fetchWithTimeout(API_JOURNAL_CREATE_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                journalId: d.journalId || undefined,
                projectCode: activeProjectCode,
                일지제목: d.title,
                일차: d.dayNumber,
                오늘의날씨: d.weather,
                현장의특징: d.feature,
                오늘의에피소드: d.episode,
                포함작업목록: orderedTaskIds.join(','),
                당일공지사항: (currentDetailData.project && currentDetailData.project.공지사항) || ''
            })
        });
        if (!res.ok) throw new Error("일지 저장 실패");
        if (!d.journalId) {
            const created = await res.json();
            const rec = Array.isArray(created) ? created[0] : created;
            d.journalId = rec.id;
        }
        const journalId = d.journalId;

        // 대기 중인 사진들을 카테고리 구분 없이 한꺼번에 병렬 업로드 (순차 업로드 대비 훨씬 빠름)
        // 실패한 파일은 pending에 그대로 남겨둬서 다음 저장 시도 때 다시 올릴 수 있게 함
        async function uploadPendingList(pendingList, fieldName, savedList) {
            const remaining = [];
            const results = await Promise.allSettled(
                pendingList.map(file => uploadSingleJournalPhoto(journalId, file, fieldName))
            );
            results.forEach((r, i) => {
                const file = pendingList[i];
                if (r.status === 'fulfilled') {
                    const uploaded = r.value || {};
                    savedList.push({
                        id: uploaded.id,
                        url: uploaded.url || URL.createObjectURL(file),
                        filename: uploaded.filename || file.name
                    });
                } else {
                    console.error(r.reason);
                    remaining.push(file);
                }
            });
            return remaining;
        }

        const [sceneRemaining, cleanupRemaining, filmRemaining] = await Promise.all([
            uploadPendingList(d.scenePending, '현장사진', d.sceneSaved),
            uploadPendingList(d.cleanupPending, '정리정돈사진', d.cleanupSaved),
            uploadPendingList(d.filmPending, '필름사진', d.filmSaved)
        ]);
        d.scenePending = sceneRemaining;
        d.cleanupPending = cleanupRemaining;
        d.filmPending = filmRemaining;

        const totalFailed = sceneRemaining.length + cleanupRemaining.length + filmRemaining.length;
        if (totalFailed > 0) {
            throw new Error(`사진 ${totalFailed}장 업로드 실패 (다시 저장을 눌러 재시도해 주세요)`);
        }

        return journalId;
    }

    // 발행 없이 지금까지 작성한 내용/사진만 저장 (창을 닫았다가 다시 열어도 남아있게)
    window.saveCurrentJournalDraft = async function() {
        saveFormIntoCurrentDraft();
        const d = dayDrafts[activeDayIndex];

        if (!d.title.trim()) {
            showToast("일지제목을 입력해주세요.", "danger");
            return;
        }

        showLoading(`${d.dayNumber}일차 임시 저장 중...`);
        try {
            await persistJournalDayDraft(d);
            showToast(`${d.dayNumber}일차 내용이 임시 저장되었습니다. 창을 닫았다 다시 열어도 남아있습니다.`, "success");
            renderJournalTabs();
            loadDayDraftIntoForm();
        } catch (error) {
            console.error(error);
            showToast("임시 저장 중 오류가 발생했습니다.", "danger");
        } finally {
            hideLoading();
        }
    };

    // n8n 최종 블로그 발행 트리거 호출 (현재 활성화된 일차 탭만 발행 - 이미 발행된 일차도 내용 추가 후 재발행 가능)
    window.submitCurrentJournalDay = async function() {
        saveFormIntoCurrentDraft();
        const d = dayDrafts[activeDayIndex];

        if (!d.title.trim()) {
            showToast("일지제목을 입력해주세요.", "danger");
            return;
        }

        const taskIds = Object.keys(taskAssignment)
            .filter(id => taskAssignment[id] === d.dayNumber)
            .sort((a, b) => (taskOrder[a] || 0) - (taskOrder[b] || 0));
        if (taskIds.length === 0) {
            showToast("포함할 시공 내역을 최소 1개 이상 선택해주세요.", "danger");
            return;
        }

        const wasAlreadyPublished = d.published;
        showLoading(wasAlreadyPublished ? `${d.dayNumber}일차 재발행 중...` : `${d.dayNumber}일차 자료 생성 중...`);
        try {
            const journalId = await persistJournalDayDraft(d);

            const pubRes = await fetchWithTimeout(API_PUBLISH_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ journalId, taskIds })
            });
            if (!pubRes.ok) throw new Error("발행 트리거 실패");

            d.published = true;

            showToast(wasAlreadyPublished
                ? `${d.dayNumber}일차 재발행 요청이 접수되었습니다! 완료 시 텔레그램으로 새 문서 링크가 발송됩니다.`
                : `${d.dayNumber}일차 발행 요청이 접수되었습니다! 완료 시 텔레그램으로 문서 링크가 발송됩니다.`);
            renderJournalTabs();
            loadDayDraftIntoForm();
            renderTaskChecklist();
        } catch (error) {
            console.error(error);
            showToast("발행 처리 중 오류가 발생했습니다.", "danger");
        } finally {
            hideLoading();
        }
    };

    // =====================================================================
    // 시공품목 설정 모달 기능
    // =====================================================================

    window.openItemConfigModal = function() {
        document.getElementById('itemConfigModal').style.display = 'flex';
        renderItemConfigList();
    };

    window.closeItemConfigModal = function() {
        document.getElementById('itemConfigModal').style.display = 'none';
    };

    let itemConfigTab = ''; // 품목설정에서 지금 보고 있는 카테고리 탭

    // 카테고리 값 '뒷정리'는 저장 값이라 그대로 두고, 화면에서만 '현장정리'로 보여준다
    function itemCategoryLabel(cat) { return cat === '뒷정리' ? '현장정리' : cat; }

    window.selectItemConfigTab = function(cat) {
        itemConfigTab = cat;
        renderItemConfigList();
        document.getElementById('itemConfigBody').scrollTop = 0;
    };

    function renderItemConfigList() {
        const container = document.getElementById('itemConfigBody');
        const tabsEl = document.getElementById('itemConfigTabs');
        if (!globalMasterItems || globalMasterItems.length === 0) {
            tabsEl.innerHTML = '';
            container.innerHTML = `<div class="empty-state">등록된 시공품목이 없습니다. 아래에서 새 품목을 추가해 주세요.</div>`;
            return;
        }

        // 카테고리별로 원본 배열의 인덱스를 묶어서 그룹핑
        const categoryGroups = new Map();
        globalMasterItems.forEach((item, idx) => {
            const cat = item.카테고리 || "기타";
            if (!categoryGroups.has(cat)) categoryGroups.set(cat, []);
            categoryGroups.get(cat).push(idx);
        });

        // 각 카테고리 내에서 우선순위(숫자) 오름차순으로 정렬
        categoryGroups.forEach((indices) => {
            indices.sort((idxA, idxB) => {
                const pA = globalMasterItems[idxA].우선순위 !== undefined ? globalMasterItems[idxA].우선순위 : 999;
                const pB = globalMasterItems[idxB].우선순위 !== undefined ? globalMasterItems[idxB].우선순위 : 999;
                return pA - pB;
            });
        });

        // 카테고리 표시 순서 고정 (목록에 없는 카테고리는 맨 뒤로)
        const CATEGORY_ORDER = ['문+틀', '샤시', '가구', '몰딩', '뒷정리', '기타'];
        const sortedCategoryEntries = Array.from(categoryGroups.entries()).sort((a, b) => {
            const rankA = CATEGORY_ORDER.indexOf(a[0]) === -1 ? CATEGORY_ORDER.length : CATEGORY_ORDER.indexOf(a[0]);
            const rankB = CATEGORY_ORDER.indexOf(b[0]) === -1 ? CATEGORY_ORDER.length : CATEGORY_ORDER.indexOf(b[0]);
            return rankA - rankB;
        });

        // 보고 있던 탭이 없어졌으면(카테고리를 바꿔 비었을 때 등) 첫 탭으로
        if (!sortedCategoryEntries.some(([c]) => c === itemConfigTab)) itemConfigTab = sortedCategoryEntries[0][0];

        tabsEl.innerHTML = sortedCategoryEntries.map(([category, indices]) =>
            `<button type="button" class="gallery-zone-tab${category === itemConfigTab ? ' active' : ''}" data-cat="${category.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}" onclick="selectItemConfigTab(this.dataset.cat)">${itemCategoryLabel(category)} (${indices.length})</button>`
        ).join('');
        const activeTab = tabsEl.querySelector('.active');
        if (activeTab) tabsEl.scrollLeft = activeTab.offsetLeft - (tabsEl.clientWidth - activeTab.offsetWidth) / 2;

        let html = "";
        sortedCategoryEntries.filter(([category]) => category === itemConfigTab).forEach(([category, indices]) => {
            indices.forEach(idx => {
                const item = globalMasterItems[idx];
                html += `
                    <div class="item-config-card" data-item-idx="${idx}">
                        <div class="item-config-card-header" onclick="openItemEditModal(${idx})">
                            <h4>${item.작업방식 === '한번에'
                                ? `🧹 ${item.품목명} <span class="item-mode-badge">${item.반복 === '매일' ? '매일' : '한 번'}${item.사진필수 ? ' · 사진필수' : ''}</span>`
                                : `📦 ${item.품목명}`}</h4>
                            <span class="accordion-icon">✏️</span>
                        </div>
                    </div>
                `;
            });
        });
        container.innerHTML = html;

        // Chrome/Windows에서 스크롤 컨테이너에 대량 innerHTML 주입 시
        // 텍스트가 페인트되지 않는 렌더링 버그 방지용 강제 리페인트
        container.style.display = 'none';
        void container.offsetHeight;
        container.style.display = '';
    }

    let editingItemIdx = null; // 편집 중인 globalMasterItems 인덱스, 신규 등록 중이면 null
    let editingItemSlots = []; // 현재 열린 팝업의 사진 슬롯 작업용 배열

    // 사진 선택 → 리사이즈 → 업로드까지 처리하고, 끝나면 onDone 콜백으로 화면 갱신
    function triggerSamplePhotoPick(구분, 품목명, 텍스트, onDone) {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'image/*';
        input.addEventListener('change', async (e) => {
            const file = e.target.files[0];
            if (!file) return;
            showLoading('샘플사진 저장 중...');
            try {
                await uploadSamplePhoto(구분, 품목명, 텍스트, file);
                const objectUrl = URL.createObjectURL(file);
                const key = `${구분}|${품목명 || ''}|${텍스트}`;
                globalSamplePhotos[key] = objectUrl;
                if (currentDetailData && currentDetailData.samplePhotos) {
                    currentDetailData.samplePhotos[key] = objectUrl;
                }
                showToast('샘플사진이 저장되었습니다.');
                if (onDone) onDone();
            } catch (error) {
                console.error(error);
                showToast('샘플사진 저장에 실패했습니다.', 'danger');
            } finally {
                hideLoading();
            }
        });
        input.click();
    }

    // 지침 줄/사진슬롯 목록을 받아서, 줄마다 [텍스트 + (핸들) + 샘플사진 썸네일 or 추가버튼] 행을 만들어줌
    // onReorder(newLines)가 주어지면 ✋ 핸들을 잡고 드래그해서 순서변경도 가능해짐 (현재는 공지사항에만 사용)
    // onRemove: 주면 줄마다 ✕(이 줄 빼기) 칸을 단다 - 현장 공지에서 쓴다
    function buildSampleLineRows(구분, 품목명, lines, map, onDone, onReorder, onRemove) {
        const wrap = document.createElement('div');
        wrap.className = 'sample-photo-line-list';

        const cleanLines = (lines || []).map(l => l.trim()).filter(l => l !== '');
        if (cleanLines.length === 0) {
            wrap.innerHTML = '<span style="font-size:12px;color:var(--text-muted);">등록된 항목이 없습니다.</span>';
            return wrap;
        }

        cleanLines.forEach((line) => {
            const row = document.createElement('div');
            row.className = 'sample-photo-line-row';

            const textSpan = document.createElement('span');
            textSpan.className = 'sample-photo-line-text';
            textSpan.textContent = line;
            row.appendChild(textSpan);

            if (onReorder) {
                row.draggable = true;
                row.addEventListener('dragstart', () => {
                    row.classList.add('dragging');
                });
                row.addEventListener('dragend', () => {
                    row.classList.remove('dragging');
                    const newLines = Array.from(wrap.querySelectorAll('.sample-photo-line-row'))
                        .map(r => r.querySelector('.sample-photo-line-text').textContent);
                    onReorder(newLines);
                });

                const handle = document.createElement('span');
                handle.className = 'sample-photo-line-handle';
                handle.title = '여기를 잡고 위아래로 드래그해서 순서 이동';
                handle.textContent = '✋';
                row.appendChild(handle);
            }

            if (onRemove) {
                const rm = document.createElement('button');
                rm.type = 'button';
                rm.className = 'sample-photo-line-remove';
                rm.title = '이 공지 빼기';
                rm.textContent = '✕';
                rm.addEventListener('click', () => onRemove(line));
                row.appendChild(rm);
            }

            const existingUrl = getSamplePhotoUrl(map, 구분, 품목명, line);
            if (existingUrl) {
                const img = document.createElement('img');
                img.src = existingUrl;
                img.className = 'sample-photo-thumb';
                img.title = '클릭해서 교체';
                img.addEventListener('click', () => triggerSamplePhotoPick(구분, 품목명, line, onDone));
                row.appendChild(img);

                const delBtn = document.createElement('button');
                delBtn.type = 'button';
                delBtn.className = 'btn-sample-photo-delete';
                delBtn.title = '샘플사진 삭제';
                delBtn.textContent = '×';
                delBtn.addEventListener('click', async () => {
                    if (!confirm('이 샘플사진을 삭제할까요?')) return;
                    showLoading('샘플사진 삭제 중...');
                    try {
                        await deleteSamplePhoto(구분, 품목명, line);
                        const key = `${구분}|${품목명 || ''}|${line}`;
                        delete globalSamplePhotos[key];
                        if (currentDetailData && currentDetailData.samplePhotos) {
                            delete currentDetailData.samplePhotos[key];
                        }
                        showToast('샘플사진이 삭제되었습니다.');
                        if (onDone) onDone();
                    } catch (error) {
                        console.error(error);
                        showToast('샘플사진 삭제에 실패했습니다.', 'danger');
                    } finally {
                        hideLoading();
                    }
                });
                row.appendChild(delBtn);
            } else {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'btn-sample-photo-add';
                btn.textContent = '📷 사진';
                btn.addEventListener('click', () => triggerSamplePhotoPick(구분, 품목명, line, onDone));
                row.appendChild(btn);
            }

            wrap.appendChild(row);
        });

        if (onReorder) {
            wrap.addEventListener('dragover', (e) => {
                e.preventDefault();
                const draggingRow = wrap.querySelector('.sample-photo-line-row.dragging');
                if (!draggingRow) return;
                const siblings = [...wrap.querySelectorAll('.sample-photo-line-row:not(.dragging)')];
                const nextSibling = siblings.find(sibling => {
                    const box = sibling.getBoundingClientRect();
                    return e.clientY <= box.top + box.height / 2;
                });
                wrap.insertBefore(draggingRow, nextSibling);
            });
        }

        return wrap;
    }

    // 품목 편집 모달의 지침/사진슬롯 목록 옆에 샘플사진 관리 UI를 그려줌 (신규 등록 중일 땐 표시 안 함)
    function renderItemEditSamplePhotos() {
        const container = document.getElementById('itemEditSamplePhotos');
        if (!container) return;
        if (editingItemIdx === null) {
            container.innerHTML = '';
            return;
        }

        const 품목명 = document.getElementById('itemEditNameInput').value.trim();
        const prepLines = document.getElementById('itemEditPrepInput').value.split('\n');
        const inspLines = document.getElementById('itemEditInspInput').value.split('\n');

        container.innerHTML = '';

        const prepSection = document.createElement('div');
        prepSection.innerHTML = '<h4 class="sample-photo-section-title">📷 밑작업 지침 샘플사진</h4>';
        prepSection.appendChild(buildSampleLineRows('밑작업지침', 품목명, prepLines, globalSamplePhotos, renderItemEditSamplePhotos));
        container.appendChild(prepSection);

        const inspSection = document.createElement('div');
        inspSection.innerHTML = '<h4 class="sample-photo-section-title" style="margin-top:14px;">📷 시공 지침 샘플사진</h4>';
        inspSection.appendChild(buildSampleLineRows('시공지침', 품목명, inspLines, globalSamplePhotos, renderItemEditSamplePhotos));
        container.appendChild(inspSection);

        const slotSection = document.createElement('div');
        slotSection.innerHTML = '<h4 class="sample-photo-section-title" style="margin-top:14px;">📷 필수 사진 슬롯 샘플사진</h4>';
        slotSection.appendChild(buildSampleLineRows('사진슬롯', 품목명, editingItemSlots, globalSamplePhotos, renderItemEditSamplePhotos));
        container.appendChild(slotSection);
    }

    // 공지사항 줄마다 샘플사진 관리 UI를 그려줌 (현장 공지는 품목명 없이 텍스트만으로 매칭)
    function renderNoticeSamplePhotos() {
        const container = document.getElementById('noticeSamplePhotos');
        if (!container) return;
        const noticeEl = document.getElementById('detailProjectNotice');
        const lines = noticeEl ? noticeEl.value.split('\n') : [];
        const map = (currentDetailData && currentDetailData.samplePhotos) || {};
        container.innerHTML = '';
        // 순서는 ✋ 끌기 대신 업무배정표처럼 '찍는 순서대로 번호' 로 정한다 (2026-10-14).
        // 정하면 공지 칸에 바로 반영하고 서버에도 바로 저장한다 (업무배정표 순서 저장과 같은 방식)
        const cleanLines = lines.map(l => l.trim()).filter(l => l !== '');
        if (cleanLines.length >= 2) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'notice-order-btn';
            btn.innerHTML = '🔢 순서 정하기 <small>찍는 순서대로 번호</small>';
            btn.onclick = () => openOrderPickCustom(
                cleanLines.map((l, i) => ({ key: 'n' + i, label: l })),
                async (keys) => {
                    const reordered = keys.map(k => cleanLines[Number(k.slice(1))]);
                    if (noticeEl) noticeEl.value = reordered.join('\n');
                    renderNoticeSamplePhotos();
                    renderNoticeQuickTags();
                    await saveProjectNotice();
                });
            container.appendChild(btn);
        }
        // ✕: 그 줄을 이 현장 공지에서 빼고 바로 저장한다 (템플릿은 그대로 - 칩을 다시 누르면 다시 들어간다)
        container.appendChild(buildSampleLineRows('공지사항', '', lines, map, renderNoticeSamplePhotos, null, async (line) => {
            if (!confirm(`"${line}"\n이 공지를 뺄까요?`)) return;
            const all = noticeEl ? noticeEl.value.split('\n') : [];
            const i = all.findIndex(l => l.trim() === line);
            if (i === -1) return;
            all.splice(i, 1);
            noticeEl.value = all.map(l => l.trim()).filter(l => l !== '').join('\n');
            renderNoticeSamplePhotos();
            renderNoticeQuickTags();
            await saveProjectNotice();
        }));
    }

    const detailProjectNoticeEl = document.getElementById('detailProjectNotice');
    if (detailProjectNoticeEl) detailProjectNoticeEl.addEventListener('input', renderNoticeSamplePhotos);

    // 지침 텍스트를 고치는 도중에도 샘플사진 목록이 실시간으로 따라가도록 연결
    const itemEditPrepInputEl = document.getElementById('itemEditPrepInput');
    const itemEditInspInputEl = document.getElementById('itemEditInspInput');
    if (itemEditPrepInputEl) itemEditPrepInputEl.addEventListener('input', renderItemEditSamplePhotos);
    if (itemEditInspInputEl) itemEditInspInputEl.addEventListener('input', renderItemEditSamplePhotos);

    window.openItemEditModal = function(idx) {
        editingItemIdx = idx;
        const item = globalMasterItems[idx];
        document.getElementById('itemEditModalTitle').textContent = '📦 시공품목 편집';
        document.getElementById('itemEditNameInput').value = item.품목명 || '';
        document.getElementById('itemEditCategoryInput').value = item.카테고리 || '문+틀';
        const parsedZone = parseZoneFloor(item.구역);
        document.getElementById('itemEditFloorInput').value = String(parsedZone.floor);
        document.getElementById('itemEditRoomInput').value = ROOM_ORDER.includes(parsedZone.room) ? parsedZone.room : '기타';
        document.getElementById('itemEditPrepInput').value = item.밑작업지침 || '';
        document.getElementById('itemEditInspInput').value = item.시공후점검지침 || '';
        document.getElementById('itemEditModeInput').value = item.작업방식 === '한번에' ? '한번에' : '';
        document.getElementById('itemEditRepeatInput').value = item.반복 === '매일' ? '매일' : '';
        document.getElementById('itemEditPhotoReqInput').checked = !!item.사진필수;
        applyItemEditModeUI();
        document.getElementById('itemEditCopyWrap').style.display = 'none';
        editingItemSlots = (item.필수사진슬롯 || '').split(',').map(s => s.trim()).filter(s => s !== '');
        renderItemEditSlotTags();
        document.getElementById('itemEditModal').style.display = 'flex';
    };

    // 새 품목: 이름에 '방2'·'거실'·'2층' 같은 말이 있으면 구역을 그걸로 미리 골라 둔다.
    // 구역 기본값이 '기타' 라서, '방2샤시 2' 를 만들고 구역을 안 바꾸면 방2 탭에 안 나왔다 (2026-10-13)
    // 사용자가 구역/층을 직접 고른 뒤에는 건드리지 않는다
    let newItemZoneTouched = false;
    function guessZoneFromName(name) {
        const str = String(name || '');
        let room = null, at = Infinity;
        ROOM_ORDER.filter(r => r !== '기타').forEach(r => {
            const i = str.indexOf(r);
            if (i !== -1 && i < at) { room = r; at = i; }
        });
        const fm = str.match(/(\d)층/);
        return { room, floor: fm ? fm[1] : null };
    }
    const itemEditNameInputEl = document.getElementById('itemEditNameInput');
    if (itemEditNameInputEl) itemEditNameInputEl.addEventListener('input', () => {
        if (editingItemIdx !== null || newItemZoneTouched) return;
        const g = guessZoneFromName(itemEditNameInputEl.value);
        document.getElementById('itemEditRoomInput').value = g.room || '기타';
        document.getElementById('itemEditFloorInput').value = g.floor && Number(g.floor) <= 5 ? g.floor : '1';
    });
    // 이름이 바뀌면 '비슷한 이름' 추천도 다시 고른다 (사용자가 직접 고른 건 그대로)
    if (itemEditNameInputEl) itemEditNameInputEl.addEventListener('input', () => {
        if (editingItemIdx !== null) return;
        refreshItemCopyOptions(false);
    });
    ['itemEditRoomInput', 'itemEditFloorInput'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.addEventListener('change', () => { newItemZoneTouched = true; });
    });

    window.openNewItemModal = function() {
        editingItemIdx = null;
        document.getElementById('itemEditModalTitle').textContent = '➕ 새 시공품목 추가';
        document.getElementById('itemEditNameInput').value = '';
        document.getElementById('itemEditCategoryInput').value = '문+틀';
        document.getElementById('itemEditFloorInput').value = '1';
        document.getElementById('itemEditRoomInput').value = '기타';
        newItemZoneTouched = false;
        document.getElementById('itemEditPrepInput').value = '';
        document.getElementById('itemEditInspInput').value = '';
        document.getElementById('itemEditModeInput').value = '';
        document.getElementById('itemEditRepeatInput').value = '매일';
        document.getElementById('itemEditPhotoReqInput').checked = false;
        applyItemEditModeUI();
        editingItemSlots = [];
        renderItemEditSlotTags();
        itemCopyPicked = false;
        document.getElementById('itemEditCopyWrap').style.display = '';
        refreshItemCopyOptions(true);
        document.getElementById('itemEditModal').style.display = 'flex';
    };

    // ===== 새 품목: 기존 품목 지침 불러오기 =====
    // '방6문' 을 만들 때 방1문+틀·방2문+틀… 의 지침을 미리 보고 그대로 넣는다.
    // 목록은 고른 카테고리의 품목만, 이름이 비슷한 것(방 이름을 뗀 나머지가 같은 것)을 위에 둔다.
    // 미리보기만 보여주고, '이 지침 넣기' 를 눌러야 칸이 채워진다.
    let itemCopyPicked = false; // 사용자가 목록에서 직접 골랐으면 이름을 고쳐도 추천으로 바꾸지 않는다
    const 방떼기 = (name) => String(name || '')
        .replace(/^\s*\d+층\s*/, '')
        .replace(/^(거실|주방|현관|방\d+)/, '')
        .replace(/\s*\d+$/, '')
        .replace(/\+?틀$/, '')   // '문+틀' 과 '문' 은 같은 일로 본다
        .trim();
    const 방종류 = (name) => {
        const m = String(name || '').replace(/^\s*\d+층\s*/, '').match(/^(거실|주방|현관|방\d+)/);
        return m ? (/^방\d+$/.test(m[1]) ? '방' : m[1]) : '';
    };
    // 0 = 안 비슷함. 이름이 같은 일(2~3) 이면 '비슷한 이름' 묶음에 들고, 같은 종류 방(방6 ↔ 방1~5)이면 더 위로
    function itemCopyScore(newName, item) {
        const a = 방떼기(newName), b = 방떼기(item.품목명);
        if (!a || !b) return 0;
        const 이름 = a === b ? 3 : (b.startsWith(a) || a.startsWith(b)) ? 2 : 0;
        if (!이름) return 0;
        return 이름 * 2 + (방종류(newName) && 방종류(newName) === 방종류(item.품목명) ? 1 : 0);
    }
    function itemCopyCandidates() {
        const category = document.getElementById('itemEditCategoryInput').value;
        const newName = document.getElementById('itemEditNameInput').value.trim();
        return globalMasterItems
            .map((item, idx) => ({ item, idx }))
            .filter(({ item }) => (item.카테고리 || '기타') === category && (String(item.밑작업지침 || '').trim() || String(item.시공후점검지침 || '').trim()))
            .map(c => Object.assign(c, { score: itemCopyScore(newName, c.item) }))
            .sort((x, y) => {
                if (x.score !== y.score) return y.score - x.score;
                const z = sortZones([x.item.구역 || '기타', y.item.구역 || '기타']);
                if ((x.item.구역 || '기타') !== (y.item.구역 || '기타')) return z[0] === (x.item.구역 || '기타') ? -1 : 1;
                return (x.item.품목명 || '').localeCompare(y.item.품목명 || '');
            });
    }
    // reset: 모달을 새로 열었거나 카테고리를 바꿨을 때 (직접 고른 것도 초기화)
    function refreshItemCopyOptions(reset) {
        const select = document.getElementById('itemEditCopySelect');
        if (!select) return;
        if (reset) itemCopyPicked = false;
        const prev = select.value;
        const list = itemCopyCandidates();
        const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        const opt = ({ item, idx }) => `<option value="${idx}">${esc(item.품목명)}${item.구역 ? ' · ' + esc(item.구역) : ''}</option>`;
        const similar = list.filter(c => c.score > 0), rest = list.filter(c => c.score === 0);
        let html = `<option value="">${list.length ? `— 품목 고르기 (${list.length}개) —` : '— 이 카테고리에 지침이 있는 품목이 없습니다 —'}</option>`;
        if (similar.length) html += `<optgroup label="비슷한 이름">${similar.map(opt).join('')}</optgroup>`;
        if (rest.length) html += similar.length ? `<optgroup label="같은 카테고리">${rest.map(opt).join('')}</optgroup>` : rest.map(opt).join('');
        select.innerHTML = html;
        if (itemCopyPicked && list.some(c => String(c.idx) === prev)) select.value = prev;
        else select.value = similar.length ? String(similar[0].idx) : '';
        renderItemCopyPreview(true);
    }
    window.renderItemCopyPreview = function(fromRefresh) {
        const select = document.getElementById('itemEditCopySelect');
        const box = document.getElementById('itemEditCopyPreview');
        if (fromRefresh !== true) itemCopyPicked = true;
        const item = select.value === '' ? null : globalMasterItems[Number(select.value)];
        if (!item) { box.innerHTML = ''; return; }
        const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const block = (title, text) => `<h4>${title}</h4>` + (String(text || '').trim() ? `<pre>${esc(String(text).trim())}</pre>` : `<div class="empty">없음</div>`);
        const 뒷정리 = item.작업방식 === '한번에';
        const slots = String(item.필수사진슬롯 || '').split(',').map(x => x.trim()).filter(Boolean);
        box.innerHTML = `<div class="item-copy-preview">` +
            (뒷정리 ? '' : block('🔧 밑작업 지침', item.밑작업지침)) +
            block(뒷정리 ? '✅ 할 일' : '🛠 시공 후 점검 지침', item.시공후점검지침) +
            (slots.length ? `<h4>📸 필수 사진</h4><pre>${esc(slots.join(' · '))}</pre>` : '') +
            `</div><button type="button" class="item-copy-apply" onclick="applyItemCopy()">✅ 이 지침 넣기</button>`;
    };
    window.applyItemCopy = function() {
        const select = document.getElementById('itemEditCopySelect');
        const item = select.value === '' ? null : globalMasterItems[Number(select.value)];
        if (!item) return;
        const prepEl = document.getElementById('itemEditPrepInput');
        const inspEl = document.getElementById('itemEditInspInput');
        if ((prepEl.value.trim() || inspEl.value.trim()) && !confirm('이미 적어 둔 지침이 있습니다. 불러온 지침으로 바꿀까요?')) return;
        prepEl.value = item.밑작업지침 || '';
        inspEl.value = item.시공후점검지침 || '';
        const slots = String(item.필수사진슬롯 || '').split(',').map(x => x.trim()).filter(Boolean);
        if (slots.length) { editingItemSlots = slots; renderItemEditSlotTags(); }
        renderItemEditSamplePhotos();
        showToast(`"${item.품목명}" 지침을 넣었습니다. 필요하면 고쳐서 저장하세요.`);
    };

    // 작업 방식이 '한 번에'(뒷정리) 이면 구역·밑작업 지침·사진 슬롯을 숨기고 반복·사진필수를 보인다.
    // 시공 후 점검 지침 칸은 '할 일' 목록으로 이름만 바꿔 그대로 쓴다 (기사님 화면의 체크 항목이 된다).
    window.applyItemEditModeUI = function() {
        const 뒷정리 = document.getElementById('itemEditModeInput').value === '한번에';
        document.getElementById('itemEditCleanupWrap').style.display = 뒷정리 ? 'block' : 'none';
        document.getElementById('itemEditZoneWrap').style.display = 뒷정리 ? 'none' : '';
        document.getElementById('itemEditPrepWrap').style.display = 뒷정리 ? 'none' : '';
        document.getElementById('itemEditSlotWrap').style.display = 뒷정리 ? 'none' : '';
        document.getElementById('itemEditInspLabel').textContent = 뒷정리
            ? '할 일 (엔터로 줄 구분 · 기사님 화면에 체크 항목으로 나옴)'
            : '시공 후 점검 지침 (엔터로 줄 구분)';
    };

    // 카테고리를 '뒷정리' 로 고르면 작업 방식도 '한 번에' 로 맞춰준다 (대부분 그렇게 쓰므로)
    window.onItemEditCategoryChange = function() {
        if (document.getElementById('itemEditCategoryInput').value === '뒷정리') {
            document.getElementById('itemEditModeInput').value = '한번에';
            applyItemEditModeUI();
        }
        if (editingItemIdx === null) refreshItemCopyOptions(true);
    };

    window.closeItemEditModal = function() {
        document.getElementById('itemEditModal').style.display = 'none';
        editingItemIdx = null;
        editingItemSlots = [];
    };

    function renderItemEditSlotTags() {
        const slotTagsHtml = editingItemSlots.map(slot =>
            `<span class="photo-slot-tag">${slot}<span class="tag-delete" onclick="removePhotoSlotModal('${slot.replace(/'/g, "\\'")}')">×</span></span>`
        ).join('');
        document.getElementById('itemEditSlotTags').innerHTML =
            slotTagsHtml || '<span style="font-size:12px;color:var(--text-muted);">등록된 사진 슬롯이 없습니다.</span>';
        renderItemEditSamplePhotos();
    }

    window.addPhotoSlotModal = function() {
        const input = document.getElementById('itemEditSlotInput');
        const slotName = input.value.trim();
        if (!slotName) return;

        if (editingItemSlots.includes(slotName)) {
            showToast('이미 등록된 슬롯명입니다.', 'warning');
            return;
        }
        editingItemSlots.push(slotName);
        input.value = '';
        renderItemEditSlotTags();
    };

    window.removePhotoSlotModal = function(slotName) {
        editingItemSlots = editingItemSlots.filter(s => s !== slotName);
        renderItemEditSlotTags();
    };

    window.saveItemEditModal = async function() {
        const idx = editingItemIdx;
        const isCreate = (idx === null);
        const nameText = document.getElementById('itemEditNameInput').value.trim();
        const categoryText = document.getElementById('itemEditCategoryInput').value;
        const zoneText = composeZone(document.getElementById('itemEditFloorInput').value, document.getElementById('itemEditRoomInput').value);
        const prepText = document.getElementById('itemEditPrepInput').value;
        const inspText = document.getElementById('itemEditInspInput').value;
        const slotsText = editingItemSlots.join(',');
        const modeText = document.getElementById('itemEditModeInput').value === '한번에' ? '한번에' : '';
        // 반복·사진필수는 '한 번에' 품목에서만 뜻이 있다. 기본 품목으로 되돌리면 같이 비운다
        const repeatText = modeText ? (document.getElementById('itemEditRepeatInput').value === '매일' ? '매일' : '') : '';
        const photoRequired = modeText ? document.getElementById('itemEditPhotoReqInput').checked : false;

        if (!nameText) {
            showToast('품목명을 입력해 주세요.', 'warning');
            return;
        }
        if (isCreate && globalMasterItems.some(item => item.품목명 === nameText)) {
            showToast('이미 존재하는 품목명입니다.', 'warning');
            return;
        }

        showLoading(`${nameText} 품목 저장 중...`);
        try {
            const requestBody = isCreate
                ? {
                    type: 'create_item',
                    품목명: nameText,
                    카테고리: categoryText,
                    구역: zoneText,
                    밑작업지침: prepText,
                    시공후점검지침: inspText,
                    필수사진슬롯: slotsText,
                    작업방식: modeText,
                    반복: repeatText,
                    사진필수: photoRequired
                }
                : {
                    type: 'update_item',
                    recordId: globalMasterItems[idx].id,
                    품목명: nameText,
                    카테고리: categoryText,
                    구역: zoneText,
                    밑작업지침: prepText,
                    시공후점검지침: inspText,
                    필수사진슬롯: slotsText,
                    작업방식: modeText,
                    반복: repeatText,
                    사진필수: photoRequired
                };

            const response = await fetchWithTimeout(API_SAVE_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(requestBody)
            });
            if (!response.ok) throw new Error('저장 실패');

            if (isCreate) {
                showToast(`${nameText} 품목이 성공적으로 등록되었습니다!`);
                await loadProjectList(true); // 방금 새로 생겼으니 캐시 말고 무조건 새로 조회
            } else {
                const item = globalMasterItems[idx];
                item.품목명 = nameText;
                item.카테고리 = categoryText;
                item.구역 = zoneText;
                item.밑작업지침 = prepText;
                item.시공후점검지침 = inspText;
                item.필수사진슬롯 = slotsText;
                item.작업방식 = modeText;
                item.반복 = repeatText;
                item.사진필수 = photoRequired;
                showToast(`${nameText} 품목 설정이 저장되었습니다!`);
            }

            closeItemEditModal();
            itemConfigTab = categoryText || '기타'; // 저장한 품목이 있는 탭으로 이동 (카테고리를 바꿨어도 바로 보이게)
            renderItemConfigList();
        } catch (error) {
            console.error(error);
            showToast('품목 저장에 실패했습니다.', 'danger');
        } finally {
            hideLoading();
        }
    };

    // 공지 및 주의사항 저장
    window.saveProjectNotice = async function() {
        if (!activeProjectCode) return;
        const noticeText = document.getElementById('detailProjectNotice').value;

        showLoading("공지사항 업데이트 중...");
        try {
            const response = await fetchWithTimeout(API_SAVE_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    type: 'update_notice',
                    projectCode: activeProjectCode,
                    noticeText: noticeText
                })
            });

            if (!response.ok) throw new Error("업데이트 오류");
            
            showToast("현장 공지 및 주의사항이 성공적으로 저장되었습니다!");
            // 데이터 재조회 및 화면 갱신
            await showProjectDetail(activeProjectCode);
            // 재조회로 전체가 다시 그려지면서 기본값(접힘)으로 돌아가므로, 저장 직후에는 다시 펼쳐서 보여줌
            const noticeBody = document.getElementById('noticeSectionBody');
            const noticeArrow = document.getElementById('noticeSectionToggleArrow');
            if (noticeBody) noticeBody.style.display = 'flex';
            if (noticeArrow) noticeArrow.textContent = '▼ 접기';
        } catch (error) {
            console.error(error);
            showToast("공지사항 저장 중 문제가 발생했습니다.", "danger");
        } finally {
            hideLoading();
        }
    };

    // ===== 중점체크사항 (사장님이 관리자 화면에서 직접 체크하는 개인 점검 메모장 - 공지사항과 달리 노션 발행에는 안 들어감) =====
    let globalCheckpointQuickList = [];

    // 자주 쓰는 중점체크 템플릿 칩 렌더링 (누르면 현재 현장의 체크리스트에 미체크 상태로 추가됨)
    function renderCheckpointQuickTags(list) {
        globalCheckpointQuickList = list || globalCheckpointQuickList || [];
        const container = document.getElementById('checkpointQuickTags');
        if (!container) return;
        container.innerHTML = "";

        if (globalCheckpointQuickList.length === 0) {
            container.innerHTML = `<span style="font-size: 12px; color: var(--text-muted); padding: 4px;">에어테이블에 등록된 중점체크 템플릿이 없습니다. 아래에서 새로 등록해 보세요!</span>`;
            return;
        }

        globalCheckpointQuickList.forEach(text => {
            const span = document.createElement('span');
            span.className = 'notice-tag';
            span.textContent = text;
            span.onclick = function() {
                addCheckpointItem(text);
            };
            container.appendChild(span);
        });
    }

    // "[✓] 텍스트" / "[ ] 텍스트" 한 줄씩으로 저장된 텍스트를 {checked, text} 배열로 파싱
    // (점검결과 필드 등 이 프로젝트 다른 곳에서도 쓰는 것과 같은 체크박스 표기 방식)
    function parseCheckpointLines(raw) {
        return (raw || "").split('\n').map(l => l.trim()).filter(l => l !== "").map(line => {
            const checked = line.startsWith('[✓]');
            const text = line.replace(/^\[[✓ ]\]\s*/, '');
            return { checked, text };
        });
    }

    function serializeCheckpointLines(lines) {
        return lines.map(l => `[${l.checked ? '✓' : ' '}] ${l.text}`).join('\n');
    }

    // 템플릿 칩을 눌러 새 항목(미체크 상태)을 현재 현장 체크리스트에 추가
    function addCheckpointItem(text) {
        const lines = parseCheckpointLines((currentDetailData.project && currentDetailData.project.중점체크사항) || "");
        if (lines.some(l => l.text === text)) {
            showToast("이미 등록된 항목입니다.", "warning");
            return;
        }
        lines.push({ checked: false, text });
        persistCheckpointLines(lines);
    }

    // 현재 현장의 중점체크사항 목록을 체크박스 행으로 렌더링
    function renderCheckpointChecklist() {
        const container = document.getElementById('checkpointChecklist');
        if (!container) return;
        const lines = parseCheckpointLines((currentDetailData.project && currentDetailData.project.중점체크사항) || "");
        container.innerHTML = "";

        // 섹션이 접혀있어도 미체크 개수가 바로 보이도록, 제목 옆에 배지로 표시
        const badge = document.getElementById('checkpointUncheckedBadge');
        if (badge) {
            const uncheckedCount = lines.filter(l => !l.checked).length;
            if (uncheckedCount > 0) {
                badge.textContent = `⚠️ 미완료 ${uncheckedCount}`;
                badge.className = 'checkpoint-unchecked-badge';
            } else {
                badge.textContent = '';
                badge.className = '';
            }
        }

        if (lines.length === 0) {
            container.innerHTML = `<span style="font-size:12px;color:var(--text-muted);padding:4px;">등록된 중점체크사항이 없습니다. 위 템플릿을 누르거나 새로 등록해 보세요.</span>`;
            return;
        }

        lines.forEach((line, idx) => {
            const row = document.createElement('div');
            row.className = `checkpoint-item-row ${line.checked ? 'checked' : ''}`;

            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.className = 'checkpoint-item-checkbox';
            checkbox.checked = line.checked;
            checkbox.addEventListener('change', () => {
                const current = parseCheckpointLines((currentDetailData.project && currentDetailData.project.중점체크사항) || "");
                current[idx].checked = checkbox.checked;
                persistCheckpointLines(current);
            });

            const textSpan = document.createElement('span');
            textSpan.className = 'checkpoint-item-text';
            textSpan.textContent = line.text;

            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'checkpoint-item-delete';
            delBtn.title = '삭제';
            delBtn.textContent = '×';
            delBtn.addEventListener('click', () => {
                const current = parseCheckpointLines((currentDetailData.project && currentDetailData.project.중점체크사항) || "");
                current.splice(idx, 1);
                persistCheckpointLines(current);
            });

            row.appendChild(checkbox);
            row.appendChild(textSpan);
            row.appendChild(delBtn);
            container.appendChild(row);
        });
    }

    // 체크/추가/삭제 즉시 자동 저장 (실제 체크리스트처럼 바로바로 반영되게 함 - 별도 저장 버튼 없음)
    async function persistCheckpointLines(lines) {
        const newText = serializeCheckpointLines(lines);
        if (currentDetailData.project) currentDetailData.project.중점체크사항 = newText;
        renderCheckpointChecklist();

        try {
            const response = await fetchWithTimeout(API_SAVE_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    type: 'update_checkpoint',
                    projectCode: activeProjectCode,
                    checklistText: newText
                })
            });
            if (!response.ok) throw new Error("저장 실패");
        } catch (error) {
            console.error(error);
            showToast("중점체크사항 저장에 실패했습니다.", "danger");
        }
    }

    // 자주 쓰는 중점체크 템플릿을 에어테이블에 실시간 등록 (자주쓰는공지 등록과 동일한 패턴)
    window.addNewCheckpointTemplateTag = async function() {
        const input = document.getElementById('detailCustomCheckpointTagInput');
        const text = input.value.trim();
        if (!text) return;

        if (globalCheckpointQuickList.includes(text)) {
            showToast("이미 등록된 중점체크 템플릿입니다.", "warning");
            input.value = "";
            return;
        }

        showLoading("새 중점체크 템플릿을 등록하는 중...");
        try {
            const response = await fetchWithTimeout("https://primary-production-a6fa.up.railway.app/webhook/film-checkpoint-template-create", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ checkText: text })
            });

            if (!response.ok) throw new Error("등록 실패");

            globalCheckpointQuickList.push(text);
            renderCheckpointQuickTags(globalCheckpointQuickList);
            // 새로 등록한 템플릿은 지금 보고 있는 현장의 체크리스트에도 바로 추가
            addCheckpointItem(text);

            input.value = "";
            showToast("중점체크 템플릿이 에어테이블에 실시간 등록되었습니다.", "success");
        } catch (error) {
            console.error(error);
            showToast("중점체크 템플릿 등록에 실패했습니다.", "danger");
        } finally {
            hideLoading();
        }
    };

    // ===== 현장 시공기사 추가 =====
    // 일정 앱(같은 주소 jayunsu22.github.io/sitenote) 설정 → 팀원 명단을 칩으로 보여주고 골라서 넣는다.
    // 두 앱이 같은 주소라 이 기기에 저장된 일정 앱 데이터(localStorage 'sitenote.v1')를 바로 읽을 수 있다.
    // 이 기기에서 일정 앱을 안 쓰면 명단이 비므로, 그때는 다른 현장에 넣었던 기사님 이름을 대신 보여준다.
    // 여러 명을 한 번에 고를 수 있고, 명단에 없는 사람은 직접 입력한다 (2026-10-14)
    let workerPickSelected = [];
    let workerPickExtra = [];  // 직접 입력한 이름 (칩으로 붙어 같이 고른 상태가 된다)
    function sitenoteTeam() {
        try {
            const raw = localStorage.getItem('sitenote.v1');
            if (!raw) return { team: [], people: {} };
            const st = (JSON.parse(raw) || {}).settings || {};
            const team = (Array.isArray(st.team) ? st.team : []).map(n => String(n || '').trim()).filter(Boolean);
            return { team: [...new Set(team)], people: (st.people && typeof st.people === 'object') ? st.people : {} };
        } catch (e) { return { team: [], people: {} }; }
    }
    function pastProjectWorkers() {
        const counts = new Map();
        (globalProjectList || []).forEach(p => String((p.fields || {}).시공기사 || '').split(',').map(n => n.trim())
            .filter(n => n && !/테스트/.test(n)).forEach(n => counts.set(n, (counts.get(n) || 0) + 1)));
        return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n);
    }
    function renderWorkerPick() {
        const { team, people } = sitenoteTeam();
        const fromTeam = team.length > 0;
        const base = fromTeam ? team : pastProjectWorkers();
        const names = [...base, ...workerPickExtra.filter(n => !base.includes(n))];
        const existing = currentDetailData.workers || [];
        const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        document.getElementById('workerPickHint').textContent = fromTeam
            ? '일정 앱 팀원 명단입니다. 넣을 사람을 눌러 고르세요 (여러 명 가능).'
            : (base.length ? '이 기기에 일정 앱 팀원 명단이 없어, 다른 현장에 넣었던 기사님을 보여줍니다.' : '고를 이름이 없습니다. 아래에 직접 입력하세요.');
        document.getElementById('workerPickChips').innerHTML = names.map(n => {
            const added = existing.includes(n);
            const on = workerPickSelected.includes(n);
            const phone = people[n] && people[n].phone ? String(people[n].phone).slice(-4) : '';
            return `<button type="button" class="worker-pick-chip${added ? ' added' : on ? ' on' : ''}" data-name="${esc(n)}"${added ? ' disabled' : ''}>` +
                `${on ? '✓ ' : ''}${esc(n)}${added ? '<small>추가됨</small>' : phone ? `<small>${esc(phone)}</small>` : ''}</button>`;
        }).join('');
        document.getElementById('workerPickChips').querySelectorAll('.worker-pick-chip:not(.added)').forEach(btn => {
            btn.addEventListener('click', () => {
                const n = btn.dataset.name;
                workerPickSelected = workerPickSelected.includes(n) ? workerPickSelected.filter(x => x !== n) : [...workerPickSelected, n];
                renderWorkerPick();
            });
        });
        const saveBtn = document.getElementById('workerPickSave');
        saveBtn.textContent = workerPickSelected.length ? `${workerPickSelected.length}명 추가하기` : '추가하기';
        saveBtn.disabled = !workerPickSelected.length;
        saveBtn.style.opacity = workerPickSelected.length ? '' : '0.5';
    }
    window.addWorkerPrompt = function() {
        if (!activeProjectCode) return;
        workerPickSelected = [];
        workerPickExtra = [];
        document.getElementById('workerPickInput').value = '';
        renderWorkerPick();
        document.getElementById('workerPickModal').style.display = 'flex';
    };
    window.closeWorkerPickModal = function() {
        document.getElementById('workerPickModal').style.display = 'none';
    };
    window.addWorkerPickTyped = function() {
        const input = document.getElementById('workerPickInput');
        const existing = currentDetailData.workers || [];
        const typed = input.value.split(',').map(n => n.trim()).filter(Boolean);
        if (!typed.length) return;
        typed.forEach(n => {
            if (existing.includes(n)) { showToast(`${n} 기사님은 이미 이 현장에 있습니다.`, 'warning'); return; }
            if (!workerPickExtra.includes(n)) workerPickExtra.push(n);
            if (!workerPickSelected.includes(n)) workerPickSelected.push(n);
        });
        input.value = '';
        renderWorkerPick();
    };
    const workerPickInputEl = document.getElementById('workerPickInput');
    if (workerPickInputEl) workerPickInputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addWorkerPickTyped(); } });

    window.saveWorkerPick = async function() {
        if (!activeProjectCode) return;
        // 입력칸에 적어 놓고 + 를 안 누른 이름도 같이 넣는다
        if (document.getElementById('workerPickInput').value.trim()) addWorkerPickTyped();
        const existingWorkers = currentDetailData.workers || [];
        const adding = workerPickSelected.filter(n => !existingWorkers.includes(n));
        if (!adding.length) return;
        const updatedWorkers = [...existingWorkers, ...adding];
        const label = adding.length === 1 ? `${adding[0]} 기사님` : `${adding.length}명`;

        closeWorkerPickModal();
        showLoading(`${label} 추가 중...`);
        try {
            const response = await fetchWithTimeout(API_SAVE_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    type: 'update_workers',
                    projectCode: activeProjectCode,
                    workersText: updatedWorkers.join(',')
                })
            });

            if (!response.ok) throw new Error("추가 오류");

            showToast(`${adding.join(', ')} 기사님이 추가되었습니다!`);
            await showProjectDetail(activeProjectCode);
        } catch (error) {
            console.error(error);
            showToast("기사님 추가 중 문제가 발생했습니다.", "danger");
        } finally {
            hideLoading();
        }
    };

    // 기사님 이름 수정 (오타 수정 등). 현장 기사 명단뿐 아니라, 이미 이 기사님으로 배정된
    // 작업 레코드들의 밑작업기사/시공기사 필드도 함께 새 이름으로 갱신해서 배정이 끊기지 않게 함
    window.renameWorkerPrompt = async function(oldName) {
        if (!activeProjectCode) return;
        const name = prompt(`"${oldName}" 기사님의 새 이름을 입력해 주세요:`, oldName);
        if (!name || !name.trim()) return;
        const newName = name.trim();
        if (newName === oldName) return;

        const existingWorkers = currentDetailData.workers || [];
        if (existingWorkers.includes(newName)) {
            showToast("이미 등록된 기사님 이름입니다.", "warning");
            return;
        }
        const updatedWorkers = existingWorkers.map(w => w === oldName ? newName : w);

        // 이 기사님으로 이미 배정된 작업들의 담당자 필드도 함께 갱신 대상으로 수집
        const affectedTasks = (currentDetailData.tasks || [])
            .filter(t => t.fields.밑작업기사 === oldName || t.fields.시공기사 === oldName)
            .map(t => {
                const upd = { id: t.id };
                if (t.fields.밑작업기사 === oldName) upd.밑작업기사 = newName;
                if (t.fields.시공기사 === oldName) upd.시공기사 = newName;
                return upd;
            });

        showLoading(`${oldName} → ${newName} 이름 수정 중...`);
        try {
            const response = await fetchWithTimeout(API_SAVE_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    type: 'update_workers',
                    projectCode: activeProjectCode,
                    workersText: updatedWorkers.join(',')
                })
            });
            if (!response.ok) throw new Error("이름 수정 오류");

            if (affectedTasks.length > 0) {
                const response2 = await fetchWithTimeout(API_SAVE_URL, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        type: 'rename_worker',
                        affectedTasks: affectedTasks
                    })
                });
                if (!response2.ok) throw new Error("배정된 작업 갱신 오류");
            }

            if (activeWorkerName === oldName) activeWorkerName = newName;

            showToast(`"${oldName}" → "${newName}"(으)로 이름이 수정되었습니다!`);
            await showProjectDetail(activeProjectCode);
        } catch (error) {
            console.error(error);
            showToast("이름 수정 중 문제가 발생했습니다.", "danger");
        } finally {
            hideLoading();
        }
    };

    // 기사님 삭제. 이미 배정된 작업이 있으면 먼저 알리고, 삭제 시 그 배정도 함께 해제
    window.deleteWorkerPrompt = async function(name) {
        if (!activeProjectCode) return;
        const existingWorkers = currentDetailData.workers || [];
        const affectedTasks = (currentDetailData.tasks || [])
            .filter(t => t.fields.밑작업기사 === name || t.fields.시공기사 === name);

        const confirmMsg = affectedTasks.length > 0
            ? `"${name}" 기사님으로 배정된 작업이 ${affectedTasks.length}건 있습니다.\n삭제하면 이 배정도 함께 해제됩니다. 계속할까요?`
            : `"${name}" 기사님을 목록에서 삭제할까요?`;
        if (!confirm(confirmMsg)) return;

        const updatedWorkers = existingWorkers.filter(w => w !== name);

        showLoading(`${name} 기사님 삭제 중...`);
        try {
            const response = await fetchWithTimeout(API_SAVE_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    type: 'update_workers',
                    projectCode: activeProjectCode,
                    workersText: updatedWorkers.join(',')
                })
            });
            if (!response.ok) throw new Error("삭제 오류");

            if (affectedTasks.length > 0) {
                const clearedTasks = affectedTasks.map(t => {
                    const upd = { id: t.id };
                    if (t.fields.밑작업기사 === name) upd.밑작업기사 = '';
                    if (t.fields.시공기사 === name) upd.시공기사 = '';
                    return upd;
                });
                const response2 = await fetchWithTimeout(API_SAVE_URL, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        type: 'rename_worker',
                        affectedTasks: clearedTasks
                    })
                });
                if (!response2.ok) throw new Error("배정 해제 오류");
            }

            if (activeWorkerName === name) activeWorkerName = null;

            showToast(`"${name}" 기사님이 삭제되었습니다.`);
            await showProjectDetail(activeProjectCode);
        } catch (error) {
            console.error(error);
            showToast("삭제 중 문제가 발생했습니다.", "danger");
        } finally {
            hideLoading();
        }
    };

    // 기사님 순서 변경 (목록 내에서 앞/뒤로 한 칸씩 이동)
    window.moveWorker = async function(name, dir) {
        if (!activeProjectCode) return;
        const existingWorkers = currentDetailData.workers || [];
        const idx = existingWorkers.indexOf(name);
        const newIdx = idx + dir;
        if (idx === -1 || newIdx < 0 || newIdx >= existingWorkers.length) return;

        const updatedWorkers = [...existingWorkers];
        [updatedWorkers[idx], updatedWorkers[newIdx]] = [updatedWorkers[newIdx], updatedWorkers[idx]];

        try {
            const response = await fetchWithTimeout(API_SAVE_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    type: 'update_workers',
                    projectCode: activeProjectCode,
                    workersText: updatedWorkers.join(',')
                })
            });
            if (!response.ok) throw new Error("순서 변경 오류");

            await showProjectDetail(activeProjectCode);
        } catch (error) {
            console.error(error);
            showToast("순서 변경 중 문제가 발생했습니다.", "danger");
        }
    };
});
