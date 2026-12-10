/**
 * surfcore-usage —— 设置页（Client 端）
 *
 * 注册到 DSH 的 settings.section slot，让用户在「设置」里直接改：
 * 查询/清理命令名、主人 QQ、SurfCore 路径、是否用图片回复。
 * 配置读写走 Host 注册的 /surfcore-usage/api/config（同源、仅回环）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-surfcore-usage',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback } = React;

    const API = '/dsh-surfcore-usage/api/config';
    // DSH 实际存在的主题令牌（用错了会回退到白色透明，浅色主题下就看不见）
    const FONT = 'var(--dsw-alias-label-primary, #1f2328)';
    const SUB = 'var(--dsw-alias-label-secondary, #5b6472)';
    const BORDER = 'var(--dsw-alias-border-l2, #d0d5dd)';
    const BRAND = 'var(--dsw-alias-brand-primary, #2f6fed)';
    const OK = 'var(--dsw-alias-state-success-primary, #2fbf71)';
    const ERR = 'var(--dsw-alias-state-error-primary, #e5484d)';
    // 中性灰：深浅主题都可见
    const SURFACE = 'rgba(127,127,127,0.06)';

    const styles = {
      wrap: { padding: '2px 0 28px', maxWidth: 720, color: FONT },
      head: { fontSize: 17, fontWeight: 600, margin: '0 0 6px', color: FONT },
      subhead: {
        fontSize: 14, fontWeight: 600, color: FONT, margin: '26px 0 12px',
        paddingTop: 18, borderTop: `1px solid ${BORDER}`,
      },
      hint: { fontSize: 12.5, margin: '0 0 22px', color: SUB, lineHeight: 1.75 },
      row: { marginBottom: 18 },
      rangeRow: { display: 'flex', alignItems: 'center', gap: 12, marginBottom: 14 },
      rangeLabel: { fontSize: 13, color: FONT, minWidth: 76 },
      range: { flex: 1, accentColor: BRAND, cursor: 'pointer' },
      rangeVal: { fontSize: 12.5, color: SUB, minWidth: 52, textAlign: 'right' },
      label: { display: 'block', fontSize: 13.5, fontWeight: 500, color: FONT, marginBottom: 6 },
      desc: { fontSize: 12, color: SUB, marginTop: 6, lineHeight: 1.65 },
      input: {
        width: '100%', boxSizing: 'border-box', padding: '8px 11px', borderRadius: 8,
        border: `1px solid ${BORDER}`, background: SURFACE, color: FONT,
        fontSize: 13.5, outline: 'none', fontFamily: 'inherit',
      },
      two: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 },
      check: { display: 'flex', alignItems: 'center', gap: 9, cursor: 'pointer', fontSize: 13.5, color: FONT },
      bar: { display: 'flex', alignItems: 'center', gap: 12, marginTop: 24, paddingTop: 18, borderTop: `1px solid ${BORDER}` },
      btn: {
        padding: '8px 20px', borderRadius: 8, border: 'none', background: BRAND, color: '#fff',
        fontSize: 13.5, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit',
      },
      btnGhost: {
        padding: '8px 16px', borderRadius: 8, border: `1px solid ${BORDER}`, background: 'transparent',
        color: SUB, fontSize: 13, cursor: 'pointer', fontFamily: 'inherit',
      },
      dot: (on) => ({
        display: 'inline-block', width: 8, height: 8, borderRadius: '50%',
        background: on ? OK : ERR, marginRight: 7,
      }),
      badge: { display: 'inline-flex', alignItems: 'center', fontSize: 12.5, color: SUB },
      msg: (kind) => ({
        fontSize: 12.5, marginLeft: 'auto',
        color: kind === 'error' ? ERR : kind === 'ok' ? OK : SUB,
      }),
      about: {
        marginTop: 30, paddingTop: 18, borderTop: `1px solid ${BORDER}`,
        display: 'flex', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap',
      },
      aboutName: { fontSize: 13, fontWeight: 600, color: FONT },
      aboutVer: {
        fontSize: 11.5, fontWeight: 600, color: BRAND,
        background: 'rgba(47,111,237,0.10)', border: '1px solid rgba(47,111,237,0.22)',
        borderRadius: 999, padding: '2px 9px', lineHeight: 1.5,
      },
      aboutDesc: { fontSize: 12, color: SUB, lineHeight: 1.7, margin: 0, width: '100%' },
      aboutLink: { color: BRAND, textDecoration: 'none' },
    };

    // 焦点态需要伪类，用一次性 style 元素（卸载时随组件一起移除）
    const FOCUS_CSS = `.scu-input:focus{border-color:${BRAND};box-shadow:0 0 0 2px rgba(47,111,237,0.18)}
.scu-input::placeholder{color:${SUB};opacity:.7}`;

    function Field({ label, desc, children }) {
      return h('div', { style: styles.row },
        h('label', { style: styles.label }, label),
        children,
        desc ? h('div', { style: styles.desc }, desc) : null);
    }

    function Section() {
      const [form, setForm] = useState(null);
      const [status, setStatus] = useState({ kind: '', text: '' });
      const [saving, setSaving] = useState(false);
      const [previewing, setPreviewing] = useState(false);
      const [preview, setPreview] = useState('');

      const load = useCallback(async () => {
        try {
          const r = await fetch(API, { credentials: 'same-origin' });
          const j = await r.json();
          if (j?.ok && j.config) setForm(j.config);
          else setStatus({ kind: 'error', text: '读取配置失败：' + (j?.error || r.status) });
        } catch (e) {
          setStatus({ kind: 'error', text: '读取配置失败：' + (e?.message || e) });
        }
      }, []);

      useEffect(() => { void load(); }, [load]);

      const set = (k) => (ev) => {
        const v = ev?.target?.type === 'checkbox' ? ev.target.checked : ev.target.value;
        setForm((prev) => ({ ...(prev || {}), [k]: v }));
        // 一改字段就把「已保存」之类的旧提示清掉
        setStatus({ kind: '', text: '' });
      };

      // 提示自动消失：成功 3s、失败 6s（成功后不需要一直挂着）
      useEffect(() => {
        const kind = status?.kind;
        if (!kind) return undefined;
        const t = setTimeout(() => {
          setStatus((cur) => (cur?.kind === kind ? { kind: '', text: '' } : cur));
        }, kind === 'ok' ? 3000 : 6000);
        return () => clearTimeout(t);
      }, [status?.kind, status?.text]);

      const save = async () => {
        if (!form) return;
        setSaving(true);
        setStatus({ kind: '', text: '' });
        try {
          const body = {
            ownerQQ: form.ownerQQ,
            surfCorePath: form.surfCorePath,
            cmdUsage: form.cmdUsage,
            cmdClear: form.cmdClear,
            imageReply: form.imageReply,
            enabled: form.enabled,
            background: form.background,
            theme: form.theme,
            cardOpacity: Number(form.cardOpacity),
            cardBlur: Number(form.cardBlur),
            accentColor: form.accentColor,
            showDevice: form.showDevice,
          };
          const r = await fetch(API, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const j = await r.json();
          if (j?.ok) {
            setForm(j.config);
            setStatus({ kind: 'ok', text: '已保存，立即生效' });
          } else {
            setStatus({ kind: 'error', text: j?.error || ('保存失败（' + r.status + '）') });
          }
        } catch (e) {
          setStatus({ kind: 'error', text: '保存失败：' + (e?.message || e) });
        } finally {
          setSaving(false);
        }
      };

      // 背景图：选中文件就立刻上传（不用先点保存）
      const onPickBackground = async (ev) => {
        const file = ev?.target?.files?.[0];
        if (!file) return;
        if (file.size > 16 * 1024 * 1024) {
          setStatus({ kind: 'error', text: '图片不能超过 16MB' });
          return;
        }
        setSaving(true);
        setStatus({ kind: '', text: '正在上传背景图…' });
        try {
          const buf = await file.arrayBuffer();
          const r = await fetch(API.replace('/config', '/background'), {
            method: 'POST', credentials: 'same-origin',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: buf,
          });
          const j = await r.json();
          if (j?.ok) {
            setForm((prev) => ({ ...(prev || {}), background: j.background }));
            setStatus({ kind: 'ok', text: '背景图已上传（点击预览查看效果）' });
          } else {
            setStatus({ kind: 'error', text: '上传失败：' + (j?.error || r.status) });
          }
        } catch (e) {
          setStatus({ kind: 'error', text: '上传失败：' + (e?.message || e) });
        } finally {
          setSaving(false);
          if (ev?.target) { try { ev.target.value = ''; } catch { /* 忽略 */ } }
        }
      };

      const removeBackground = async () => {
        setSaving(true);
        try {
          const r = await fetch(API.replace('/config', '/background'), {
            method: 'DELETE', credentials: 'same-origin',
          });
          const j = await r.json();
          if (j?.ok) {
            setForm((prev) => ({ ...(prev || {}), background: '' }));
            setStatus({ kind: 'ok', text: '已清除背景图' });
          } else {
            setStatus({ kind: 'error', text: '清除失败：' + (j?.error || r.status) });
          }
        } catch (e) {
          setStatus({ kind: 'error', text: '清除失败：' + (e?.message || e) });
        } finally {
          setSaving(false);
        }
      };

      const doPreview = async () => {        if (!form) return;
        setPreviewing(true);
        setPreview('');
        try {
          const r = await fetch(API.replace('/config', '/preview'), {
            method: 'POST', credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              background: form.background, theme: form.theme,
              cardOpacity: Number(form.cardOpacity), cardBlur: Number(form.cardBlur),
              accentColor: form.accentColor, showDevice: !!form.showDevice,
            }),
          });
          const j = await r.json();
          if (j?.ok && j.image) setPreview(j.image);
          else setStatus({ kind: 'error', text: '预览失败：' + (j?.error || r.status) });
        } catch (e) {
          setStatus({ kind: 'error', text: '预览失败：' + (e?.message || e) });
        } finally {
          setPreviewing(false);
        }
      };

      if (!form) {
        return h('div', { style: styles.wrap },
          h('div', { style: styles.head }, 'SurfCore 用量'),
          h('div', { style: styles.hint }, status.text || '正在读取配置…'));
      }

      const usageCmd = '/' + (form.cmdUsage || 'surfuse');
      const clearCmd = '/' + (form.cmdClear || 'surfclear');

      return h('div', { style: styles.wrap },
        h('style', null, FOCUS_CSS),
        h('div', { style: styles.head }, 'SurfCore 用量'),
        h('div', { style: styles.hint },
          '在 QQ 里发指令查询 SurfCore 的每日 Token 与人民币消耗。独立插件：自己连接 OneBot，不修改 SurfCore。',
          h('br'),
          h('span', { style: styles.badge },
            h('span', { style: styles.dot(!!form.connected) }),
            form.connected ? '已连接 OneBot' : '未连接 OneBot（检查 SnowLuma 是否在运行）')),

        h(Field, {
          label: '查询命令',
          desc: `当前：${usageCmd}（查今天）  ${usageCmd} 2026-11-29（指定日期）`,
        }, h('input', {
          className: 'scu-input', style: styles.input, value: form.cmdUsage || '', onChange: set('cmdUsage'),
          placeholder: 'surfuse', spellCheck: false,
        })),

        h(Field, {
          label: '清理命令',
          desc: `当前：${clearCmd} 2026-11-29（删除该日账本记录，先备份）`,
        }, h('input', {
          className: 'scu-input', style: styles.input, value: form.cmdClear || '', onChange: set('cmdClear'),
          placeholder: 'surfclear', spellCheck: false,
        })),

        h(Field, {
          label: '主人 QQ',
          desc: '只有这个 QQ 号发的指令会被响应，其他人发送会被静默忽略。',
        }, h('input', {
          className: 'scu-input', style: styles.input, value: form.ownerQQ || '', onChange: set('ownerQQ'),
          placeholder: '留空自动从 SurfCore 配置读取', inputMode: 'numeric',
        })),

        h(Field, {
          label: 'SurfCore 路径',
          desc: 'SurfCore 的安装目录（含 src/bridge.js 与 state/）。留空自动探测。',
        }, h('input', {
          className: 'scu-input', style: styles.input, value: form.surfCorePath || '', onChange: set('surfCorePath'),
          placeholder: '留空自动探测', spellCheck: false,
        })),

        h(Field, { label: '回复方式' },
          h('label', { style: styles.check },
            h('input', { type: 'checkbox', checked: !!form.imageReply, onChange: set('imageReply') }),
            '发送图片卡片（未安装 Pillow 时自动回退文本）')),

        h('div', { style: styles.subhead }, '悬浮框样式'),

        h(Field, {
          label: '主题',
          desc: '卡片配色。浅色毛玻璃用深色字，任何壁纸上都读得清；深色毛玻璃适合夜间。',
        }, h('select', {
          className: 'scu-input', style: styles.input, value: form.theme || 'light',
          onChange: set('theme'),
        },
          h('option', { value: 'light' }, '浅色毛玻璃（默认，深色字）'),
          h('option', { value: 'dark' }, '深色毛玻璃（夜间用）'))),

        h(Field, {
          label: '背景图',
          desc: '上传一张图铺满并模糊作为毛玻璃底（PNG/JPG/WebP/GIF/BMP，≤16MB）。不传时用内置的「大肥鱼竖屏壁纸」。',
        },
          h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
            h('input', {
              type: 'file', accept: 'image/*',
              style: { ...styles.input, padding: '6px', flex: '1 1 220px' },
              onChange: onPickBackground,
            }),
            form.background
              ? h('button', {
                  type: 'button', style: styles.btnGhost,
                  onClick: () => { void removeBackground(); },
                }, '清除背景图')
              : null),
          form.background
            ? h('div', { style: styles.hint }, '当前：' + form.background)
            : null),

        h('div', { style: styles.rangeRow },
          h('span', { style: styles.rangeLabel }, '不透明度'),
          h('input', {
            type: 'range', min: '0.2', max: '1', step: '0.02', style: styles.range,
            value: form.cardOpacity ?? 0.2, onChange: set('cardOpacity'),
          }),
          h('span', { style: styles.rangeVal }, Math.round((Number(form.cardOpacity) || 0.2) * 100) + '%')),

        h('div', { style: styles.rangeRow },
          h('span', { style: styles.rangeLabel }, '毛玻璃模糊'),
          h('input', {
            type: 'range', min: '0', max: '24', step: '1', style: styles.range,
            value: form.cardBlur === undefined ? 9 : Number(form.cardBlur),
            onChange: set('cardBlur'),
          }),
          h('span', { style: styles.rangeVal }, (form.cardBlur === undefined ? 9 : Number(form.cardBlur)) + ' px')),

        h(Field, {
          label: '强调色',
          desc: '留空则用主题默认色；选中后覆盖主题强调色。',
        }, h('input', {
          type: 'color', style: { ...styles.input, width: 72, padding: '4px 6px', height: 38 },
          value: form.accentColor || '#6c5ce7', onChange: set('accentColor'),
        })),

        h(Field, { label: '附加信息' },
          h('label', { style: styles.check },
            h('input', { type: 'checkbox', checked: form.showDevice !== false, onChange: set('showDevice') }),
            '卡片底部显示设备信息（CPU / 内存 / 运行时间）')),

        h('div', { style: styles.bar },
          h('button', {
            style: styles.btnGhost, onClick: doPreview, disabled: previewing || saving,
          }, previewing ? '预览中…' : '预览效果'),
          preview ? h('img', {
            src: preview,
            alt: '预览',
            style: {
              display: 'block', maxWidth: '100%', marginTop: 16, borderRadius: 12,
              border: `1px solid ${BORDER}`,
            },
          }) : null),

        h('div', { style: styles.bar },
          h('button', { style: styles.btn, onClick: save, disabled: saving },
            saving ? '保存中…' : '保存'),
          h('button', { style: styles.btnGhost, onClick: load, disabled: saving }, '重新读取'),
          h('span', { style: styles.msg(status.kind) }, status.text || '')),

        // ── 关于 ───────────────────────────────────────────────
        h('div', { style: styles.about },
          h('span', { style: styles.aboutName }, 'SurfCore 用量'),
          h('span', { style: styles.aboutVer }, 'v' + (form.version || '—')),
          h('span', { style: { fontSize: 12, color: SUB } },
            'Open source · MIT'),
          h('p', { style: styles.aboutDesc },
            '在 QQ 里用 /surfuse 查看 DeepSeek Harness 的 token 用量与花费，直接复用 SurfCore 的用量账本。',
            h('br'),
            h('a', {
              style: styles.aboutLink,
              href: 'https://github.com/yxl826/dsh-surfcore-usage',
              target: '_blank',
              rel: 'noreferrer',
            }, 'github.com/yxl826/dsh-surfcore-usage'),
            '  ·  ',
            h('a', {
              style: styles.aboutLink,
              href: 'https://www.npmjs.com/package/dsh-surfcore-usage',
              target: '_blank',
              rel: 'noreferrer',
            }, 'npm'),
            '  ·  需要先装好 SurfCore')),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(
          () => ctx.slots.inject('settings.section', () => ctx.slots.register(
            { name: 'settings.section', id: 'dsh-surfcore-usage', order: 8, label: () => 'SurfCore 用量' },
            Section,
          ), 'dsh-surfcore-usage: settings section'),
          'dsh-surfcore-usage: settings section',
        );
      },
    };
  },
});