/* 학생은 브라우저를 닫으면 자동 로그아웃 (운영자 지시 2026-12-10)
   - 로그인 표시는 그대로 localStorage에 두고, '브라우저가 켜져 있는 동안만' 있는 쿠키(만료일 없음)로 확인해요.
   - 쿠키가 없는데 학생 로그인이 남아 있으면 = 브라우저를 닫았다가 다시 연 것 → 학생 로그인만 지워요.
   - 관리자 로그인(shadowing_admin_token)은 건드리지 않아요(지금처럼 유지). */
(function () {
  try {
    var C = 'bk_student_alive';
    var alive = document.cookie.split(';').some(function (c) { return c.trim().indexOf(C + '=') === 0; });
    if (!alive) {
      if (localStorage.getItem('shadowing_member_token')) {
        ['shadowing_member_token', 'shadowing_member_username', 'shadowing_member_name'].forEach(function (k) { localStorage.removeItem(k); });
      }
      document.cookie = C + '=1; path=/; SameSite=Lax' + (location.protocol === 'https:' ? '; Secure' : '');
    }
  } catch (e) {}
})();
