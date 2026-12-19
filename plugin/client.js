/**
 * Client half of the dsh-remote bundle.
 *
 * Adds the "手机访问" page to DSH Settings:
 *   - `settings.section`      the page itself (id `dsh-remote`, order 50)
 *   - `settings.section.icon` its navigation icon (same id)
 *
 * Panel data uses two transports, probed in this order:
 *   1. same-origin (protocol §5.2): GET/POST `/dsh-remote/panel.json` on the
 *      DSH Host web server. The Desktop window is served from the
 *      `dsh-app://app` custom protocol whose main-process forwarder
 *      authenticates page requests against the Host, so this is the plain,
 *      CORS-free path.
 *   2. the gateway's loopback API (protocol §5.1): GET/POST
 *      `{base}/api/v1/desktop/panel`, POST requiring header `X-Dsh-Panel: 1`.
 *      A `file:` document has no Host route, so the client probes
 *      127.0.0.1:8765..8770 once and caches the resolved base.
 *
 * No other plugin's DOM, module, or package is read; only `react` from the
 * module table and `--dsw-alias-*` theme tokens are used.
 */
window.__ModuleLoader__.load({
  id: 'dsh-remote',
  factory(require) {
    /**
     * Diagnostics for the desktop panel registration, mirrored on the page
     * global so a reload or DevTools console shows where registration stopped.
     * Never carries pairing secrets.
     *
     * It is created INSIDE the factory on purpose: this bundle is a classic
     * script that the combo loader may execute more than once (prefetch,
     * rebuild), and top-level lexical declarations would throw
     * "Identifier ... has already been declared" on the second execution.
     */
    const panelDiagnostics = {
      stage: 'script-evaluated',
      error: null,
      failed: false,
      localeRegistered: false,
      sectionRegistered: false,
      iconRegistered: false,
      updatedAt: Date.now(),
    }
    globalThis.__dshRemotePanelState = panelDiagnostics

    /**
     * Record one lifecycle stage of the client half.
     * @param {string} stage stage name.
     * @returns {void}
     */
    function markPanelStage(stage) {
      panelDiagnostics.stage = stage
      panelDiagnostics.updatedAt = Date.now()
    }

    /**
     * Record one failure and mirror it to the console (the Host captures
     * renderer console errors into desktop-next.log, so this survives even
     * without DevTools).
     * @param {string} stage stage where the failure happened.
     * @param {unknown} error thrown value.
     * @returns {void}
     */
    function reportPanelFailure(stage, error) {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      panelDiagnostics.failed = true
      panelDiagnostics.stage = stage
      panelDiagnostics.error = message
      panelDiagnostics.updatedAt = Date.now()
      try {
        console.error(`[dsh-remote] panel registration failed at ${stage}: ${message}`)
      } catch {
        // Console mirroring must never break the plugin.
      }
    }

    try {
      return createPlugin(require)
    } catch (error) {
      reportPanelFailure('factory', error)
      return {
        inject: [],
        apply() {},
      }
    }

    /**
     * Build the plugin object. Nested in the factory so a throw while reading
     * `react` (or in the vendored encoder) degrades to an inert plugin plus a
     * recorded diagnostic instead of an unloadable entry.
     * @param {(spec: string) => unknown} require the client module table lookup.
     * @returns {object} the Cordis plugin object.
     */
    function createPlugin(require) {
      const React = require('react')
      const h = React.createElement
      const { useCallback, useEffect, useMemo, useRef, useState } = React

    /** Locale namespace for every string this panel renders. */
    const NS = 'dsh-remote'

    // ------------------------------------------------------------------
    // Locale dictionaries (the client bundle is one served file, so every
    // visible string is registered through ctx.locale at apply time)
    // ------------------------------------------------------------------

    const zh = {
      nav: '手机访问',
      title: '手机访问',
      intro: '在局域网内用手机 App 查看并操作这台电脑上的 DSH 会话。',
      loading: '正在读取面板数据…',
      unreachableTitle: '网关未启动',
      unreachableHint: '无法连接到本机的 DSH 远程网关（端口 {port}）。请确认插件已启用且 DSH 正在运行。',
      unsupportedTitle: '网关不支持面板接口',
      unsupportedHint: '已连接到网关，但它没有提供桌面面板接口。请更新 DSH 远程插件。',
      loadErrorTitle: '读取失败',
      loadErrorHint: '读取面板数据失败（HTTP {status}）。',
      retry: '重试',
      pairTitle: '扫码配对',
      pairHint: '用手机上的 DSH 远程 App 扫描二维码；手机和电脑需要在同一局域网。',
      qrLabel: '配对二维码',
      qrUnavailable: '二维码不可用',
      addressesTitle: '局域网地址',
      addressesEmpty: '未找到局域网地址，请检查网络连接。',
      preferred: '推荐',
      copy: '复制',
      copied: '已复制',
      working: '处理中…',
      copyFailed: '无法复制，请手动选择文本复制。',
      tokenTitle: '配对令牌',
      tokenHint: '重新生成后，已配对的手机需要重新扫码。',
      tokenCopy: '复制完整令牌',
      tokenRegenerate: '重新生成',
      tokenConfirm: '重新生成令牌？已配对的手机将立即失效，需要重新扫码。',
      tokenRegenerated: '已重新生成配对令牌，请重新扫码。',
      tokenCopyFailed: '无法读取令牌，请稍后重试。',
      enableTitle: '启用手机访问',
      enableHint: '在局域网内开放网关（端口 {port}）；关闭后手机将无法连接。',
      enableSaved: '设置已保存，重启 DSH 后生效。',
      disableSaved: '已关闭手机访问，重启 DSH 后生效。',
      enableSaveFailed: '设置未能保存，请在插件配置里手动修改 enabled。',
      connectionsTitle: '在线连接',
      connectionsHint: '手机 App 当前建立的实时连接数。',
      devicesTitle: '已配对设备',
      devicesCount: '{n} 台',
      devicesEmpty: '还没有配对设备。',
      deviceUnknown: '未知设备',
      deviceLastSeen: '最近活跃：{time}',
      deviceAddress: '地址：{address}',
      deviceRemove: '移除',
      deviceRemoveConfirm: '移除这台设备？',
      deviceRemoved: '已移除该设备。',
      timeJustNow: '刚刚',
      timeMinutesAgo: '{n} 分钟前',
      timeHoursAgo: '{n} 小时前',
      timeDaysAgo: '{n} 天前',
      timeNever: '从未',
      firewallTitle: '手机连不上？',
      firewallHint: '检查 Windows 防火墙是否允许端口 {port}，并确认手机和电脑在同一局域网。',
      confirm: '确认',
      cancel: '取消',
      actionFailed: '操作失败（HTTP {status}）。',
      actionNetworkFailed: '操作失败，无法连接到网关。',
      sameOrigin: '同源 /dsh-remote/panel.json',
      debugDisconnected: '未连接',
      unknownOrigin: '未知来源',
      debugGateway: '网关',
      diag: '诊断',
      probes: '{n} 次探测',
    }

    const en = {
      nav: 'DSH Remote',
      title: 'Phone access',
      intro: 'View and control DSH sessions on this computer from the phone app over the local network.',
      loading: 'Loading panel data…',
      unreachableTitle: 'Gateway not running',
      unreachableHint: 'Cannot reach the DSH Remote gateway on this computer (port {port}). Make sure the plugin is enabled and DSH is running.',
      unsupportedTitle: 'Gateway lacks the panel API',
      unsupportedHint: 'The gateway answered, but it does not expose the desktop panel API. Update the DSH Remote plugin.',
      loadErrorTitle: 'Could not load',
      loadErrorHint: 'Could not load panel data (HTTP {status}).',
      retry: 'Retry',
      pairTitle: 'Pair by QR code',
      pairHint: 'Scan the QR code with the DSH Remote app on your phone. The phone and this computer must be on the same network.',
      qrLabel: 'Pairing QR code',
      qrUnavailable: 'QR code unavailable',
      addressesTitle: 'LAN addresses',
      addressesEmpty: 'No LAN address found. Check the network connection.',
      preferred: 'Preferred',
      copy: 'Copy',
      copied: 'Copied',
      working: 'Working…',
      copyFailed: 'Could not copy. Select the text and copy it manually.',
      tokenTitle: 'Pairing token',
      tokenHint: 'Regenerating makes every paired phone scan again.',
      tokenCopy: 'Copy full token',
      tokenRegenerate: 'Regenerate',
      tokenConfirm: 'Regenerate the token? Every paired phone stops working and must scan again.',
      tokenRegenerated: 'Token regenerated. Scan again on your phone.',
      tokenCopyFailed: 'Could not read the token. Try again.',
      enableTitle: 'Enable phone access',
      enableHint: 'Opens the gateway on the local network (port {port}). Phones cannot connect while it is off.',
      enableSaved: 'Setting saved. Restart DSH to apply.',
      disableSaved: 'Phone access turned off. Restart DSH to apply.',
      enableSaveFailed: 'Could not save the setting. Change enabled in the plugin config instead.',
      connectionsTitle: 'Active connections',
      connectionsHint: 'Live connections from phone apps right now.',
      devicesTitle: 'Paired devices',
      devicesCount: '{n}',
      devicesEmpty: 'No devices paired yet.',
      deviceUnknown: 'Unknown device',
      deviceLastSeen: 'Last active: {time}',
      deviceAddress: 'Address: {address}',
      deviceRemove: 'Remove',
      deviceRemoveConfirm: 'Remove this device?',
      deviceRemoved: 'Device removed.',
      timeJustNow: 'Just now',
      timeMinutesAgo: '{n} min ago',
      timeHoursAgo: '{n} h ago',
      timeDaysAgo: '{n} d ago',
      timeNever: 'Never',
      firewallTitle: 'Cannot connect?',
      firewallHint: 'Check that Windows Firewall allows port {port} and that the phone is on the same network.',
      confirm: 'Confirm',
      cancel: 'Cancel',
      actionFailed: 'Action failed (HTTP {status}).',
      actionNetworkFailed: 'Action failed. Cannot reach the gateway.',
      sameOrigin: 'same origin /dsh-remote/panel.json',
      debugDisconnected: 'disconnected',
      unknownOrigin: 'unknown origin',
      debugGateway: 'gateway',
      diag: 'Diagnostics',
      probes: '{n} probes',
    }

    // ------------------------------------------------------------------
    // QR encoder
    //
    // Vendored qrcode-generator v1.4.4 (Kazuhiko Arase, MIT). The readable
    // source of record is plugin/qr.js; this block is its inlined copy because
    // a DSH client bundle is served as one self-contained file and cannot
    // import a sibling file. Keep the two in sync.
    // ------------------------------------------------------------------
    // --- vendored: qrcode-generator v1.4.4 (MIT) begin ---
    //
    // QR Code Generator for JavaScript
    //
    // Copyright (c) 2009 Kazuhiko Arase
    //
    // URL: http://www.d-project.com/
    //
    // Licensed under the MIT license:
    //  http://www.opensource.org/licenses/mit-license.php
    //
    // The word 'QR Code' is registered trademark of
    // DENSO WAVE INCORPORATED
    //  http://www.denso-wave.com/qrcode/faqpatent-e.html
    //
    //---------------------------------------------------------------------

    var qrcode = function() {

      //---------------------------------------------------------------------
      // qrcode
      //---------------------------------------------------------------------

      /**
       * qrcode
       * @param typeNumber 1 to 40
       * @param errorCorrectionLevel 'L','M','Q','H'
       */
      var qrcode = function(typeNumber, errorCorrectionLevel) {

        var PAD0 = 0xEC;
        var PAD1 = 0x11;

        var _typeNumber = typeNumber;
        var _errorCorrectionLevel = QRErrorCorrectionLevel[errorCorrectionLevel];
        var _modules = null;
        var _moduleCount = 0;
        var _dataCache = null;
        var _dataList = [];

        var _this = {};

        var makeImpl = function(test, maskPattern) {

          _moduleCount = _typeNumber * 4 + 17;
          _modules = function(moduleCount) {
            var modules = new Array(moduleCount);
            for (var row = 0; row < moduleCount; row += 1) {
              modules[row] = new Array(moduleCount);
              for (var col = 0; col < moduleCount; col += 1) {
                modules[row][col] = null;
              }
            }
            return modules;
          }(_moduleCount);

          setupPositionProbePattern(0, 0);
          setupPositionProbePattern(_moduleCount - 7, 0);
          setupPositionProbePattern(0, _moduleCount - 7);
          setupPositionAdjustPattern();
          setupTimingPattern();
          setupTypeInfo(test, maskPattern);

          if (_typeNumber >= 7) {
            setupTypeNumber(test);
          }

          if (_dataCache == null) {
            _dataCache = createData(_typeNumber, _errorCorrectionLevel, _dataList);
          }

          mapData(_dataCache, maskPattern);
        };

        var setupPositionProbePattern = function(row, col) {

          for (var r = -1; r <= 7; r += 1) {

            if (row + r <= -1 || _moduleCount <= row + r) continue;

            for (var c = -1; c <= 7; c += 1) {

              if (col + c <= -1 || _moduleCount <= col + c) continue;

              if ( (0 <= r && r <= 6 && (c == 0 || c == 6) )
                  || (0 <= c && c <= 6 && (r == 0 || r == 6) )
                  || (2 <= r && r <= 4 && 2 <= c && c <= 4) ) {
                _modules[row + r][col + c] = true;
              } else {
                _modules[row + r][col + c] = false;
              }
            }
          }
        };

        var getBestMaskPattern = function() {

          var minLostPoint = 0;
          var pattern = 0;

          for (var i = 0; i < 8; i += 1) {

            makeImpl(true, i);

            var lostPoint = QRUtil.getLostPoint(_this);

            if (i == 0 || minLostPoint > lostPoint) {
              minLostPoint = lostPoint;
              pattern = i;
            }
          }

          return pattern;
        };

        var setupTimingPattern = function() {

          for (var r = 8; r < _moduleCount - 8; r += 1) {
            if (_modules[r][6] != null) {
              continue;
            }
            _modules[r][6] = (r % 2 == 0);
          }

          for (var c = 8; c < _moduleCount - 8; c += 1) {
            if (_modules[6][c] != null) {
              continue;
            }
            _modules[6][c] = (c % 2 == 0);
          }
        };

        var setupPositionAdjustPattern = function() {

          var pos = QRUtil.getPatternPosition(_typeNumber);

          for (var i = 0; i < pos.length; i += 1) {

            for (var j = 0; j < pos.length; j += 1) {

              var row = pos[i];
              var col = pos[j];

              if (_modules[row][col] != null) {
                continue;
              }

              for (var r = -2; r <= 2; r += 1) {

                for (var c = -2; c <= 2; c += 1) {

                  if (r == -2 || r == 2 || c == -2 || c == 2
                      || (r == 0 && c == 0) ) {
                    _modules[row + r][col + c] = true;
                  } else {
                    _modules[row + r][col + c] = false;
                  }
                }
              }
            }
          }
        };

        var setupTypeNumber = function(test) {

          var bits = QRUtil.getBCHTypeNumber(_typeNumber);

          for (var i = 0; i < 18; i += 1) {
            var mod = (!test && ( (bits >> i) & 1) == 1);
            _modules[Math.floor(i / 3)][i % 3 + _moduleCount - 8 - 3] = mod;
          }

          for (var i = 0; i < 18; i += 1) {
            var mod = (!test && ( (bits >> i) & 1) == 1);
            _modules[i % 3 + _moduleCount - 8 - 3][Math.floor(i / 3)] = mod;
          }
        };

        var setupTypeInfo = function(test, maskPattern) {

          var data = (_errorCorrectionLevel << 3) | maskPattern;
          var bits = QRUtil.getBCHTypeInfo(data);

          // vertical
          for (var i = 0; i < 15; i += 1) {

            var mod = (!test && ( (bits >> i) & 1) == 1);

            if (i < 6) {
              _modules[i][8] = mod;
            } else if (i < 8) {
              _modules[i + 1][8] = mod;
            } else {
              _modules[_moduleCount - 15 + i][8] = mod;
            }
          }

          // horizontal
          for (var i = 0; i < 15; i += 1) {

            var mod = (!test && ( (bits >> i) & 1) == 1);

            if (i < 8) {
              _modules[8][_moduleCount - i - 1] = mod;
            } else if (i < 9) {
              _modules[8][15 - i - 1 + 1] = mod;
            } else {
              _modules[8][15 - i - 1] = mod;
            }
          }

          // fixed module
          _modules[_moduleCount - 8][8] = (!test);
        };

        var mapData = function(data, maskPattern) {

          var inc = -1;
          var row = _moduleCount - 1;
          var bitIndex = 7;
          var byteIndex = 0;
          var maskFunc = QRUtil.getMaskFunction(maskPattern);

          for (var col = _moduleCount - 1; col > 0; col -= 2) {

            if (col == 6) col -= 1;

            while (true) {

              for (var c = 0; c < 2; c += 1) {

                if (_modules[row][col - c] == null) {

                  var dark = false;

                  if (byteIndex < data.length) {
                    dark = ( ( (data[byteIndex] >>> bitIndex) & 1) == 1);
                  }

                  var mask = maskFunc(row, col - c);

                  if (mask) {
                    dark = !dark;
                  }

                  _modules[row][col - c] = dark;
                  bitIndex -= 1;

                  if (bitIndex == -1) {
                    byteIndex += 1;
                    bitIndex = 7;
                  }
                }
              }

              row += inc;

              if (row < 0 || _moduleCount <= row) {
                row -= inc;
                inc = -inc;
                break;
              }
            }
          }
        };

        var createBytes = function(buffer, rsBlocks) {

          var offset = 0;

          var maxDcCount = 0;
          var maxEcCount = 0;

          var dcdata = new Array(rsBlocks.length);
          var ecdata = new Array(rsBlocks.length);

          for (var r = 0; r < rsBlocks.length; r += 1) {

            var dcCount = rsBlocks[r].dataCount;
            var ecCount = rsBlocks[r].totalCount - dcCount;

            maxDcCount = Math.max(maxDcCount, dcCount);
            maxEcCount = Math.max(maxEcCount, ecCount);

            dcdata[r] = new Array(dcCount);

            for (var i = 0; i < dcdata[r].length; i += 1) {
              dcdata[r][i] = 0xff & buffer.getBuffer()[i + offset];
            }
            offset += dcCount;

            var rsPoly = QRUtil.getErrorCorrectPolynomial(ecCount);
            var rawPoly = qrPolynomial(dcdata[r], rsPoly.getLength() - 1);

            var modPoly = rawPoly.mod(rsPoly);
            ecdata[r] = new Array(rsPoly.getLength() - 1);
            for (var i = 0; i < ecdata[r].length; i += 1) {
              var modIndex = i + modPoly.getLength() - ecdata[r].length;
              ecdata[r][i] = (modIndex >= 0)? modPoly.getAt(modIndex) : 0;
            }
          }

          var totalCodeCount = 0;
          for (var i = 0; i < rsBlocks.length; i += 1) {
            totalCodeCount += rsBlocks[i].totalCount;
          }

          var data = new Array(totalCodeCount);
          var index = 0;

          for (var i = 0; i < maxDcCount; i += 1) {
            for (var r = 0; r < rsBlocks.length; r += 1) {
              if (i < dcdata[r].length) {
                data[index] = dcdata[r][i];
                index += 1;
              }
            }
          }

          for (var i = 0; i < maxEcCount; i += 1) {
            for (var r = 0; r < rsBlocks.length; r += 1) {
              if (i < ecdata[r].length) {
                data[index] = ecdata[r][i];
                index += 1;
              }
            }
          }

          return data;
        };

        var createData = function(typeNumber, errorCorrectionLevel, dataList) {

          var rsBlocks = QRRSBlock.getRSBlocks(typeNumber, errorCorrectionLevel);

          var buffer = qrBitBuffer();

          for (var i = 0; i < dataList.length; i += 1) {
            var data = dataList[i];
            buffer.put(data.getMode(), 4);
            buffer.put(data.getLength(), QRUtil.getLengthInBits(data.getMode(), typeNumber) );
            data.write(buffer);
          }

          // calc num max data.
          var totalDataCount = 0;
          for (var i = 0; i < rsBlocks.length; i += 1) {
            totalDataCount += rsBlocks[i].dataCount;
          }

          if (buffer.getLengthInBits() > totalDataCount * 8) {
            throw 'code length overflow. ('
              + buffer.getLengthInBits()
              + '>'
              + totalDataCount * 8
              + ')';
          }

          // end code
          if (buffer.getLengthInBits() + 4 <= totalDataCount * 8) {
            buffer.put(0, 4);
          }

          // padding
          while (buffer.getLengthInBits() % 8 != 0) {
            buffer.putBit(false);
          }

          // padding
          while (true) {

            if (buffer.getLengthInBits() >= totalDataCount * 8) {
              break;
            }
            buffer.put(PAD0, 8);

            if (buffer.getLengthInBits() >= totalDataCount * 8) {
              break;
            }
            buffer.put(PAD1, 8);
          }

          return createBytes(buffer, rsBlocks);
        };

        _this.addData = function(data, mode) {

          mode = mode || 'Byte';

          var newData = null;

          switch(mode) {
          case 'Numeric' :
            newData = qrNumber(data);
            break;
          case 'Alphanumeric' :
            newData = qrAlphaNum(data);
            break;
          case 'Byte' :
            newData = qr8BitByte(data);
            break;
          case 'Kanji' :
            newData = qrKanji(data);
            break;
          default :
            throw 'mode:' + mode;
          }

          _dataList.push(newData);
          _dataCache = null;
        };

        _this.isDark = function(row, col) {
          if (row < 0 || _moduleCount <= row || col < 0 || _moduleCount <= col) {
            throw row + ',' + col;
          }
          return _modules[row][col];
        };

        _this.getModuleCount = function() {
          return _moduleCount;
        };

        _this.make = function() {
          if (_typeNumber < 1) {
            var typeNumber = 1;

            for (; typeNumber < 40; typeNumber++) {
              var rsBlocks = QRRSBlock.getRSBlocks(typeNumber, _errorCorrectionLevel);
              var buffer = qrBitBuffer();

              for (var i = 0; i < _dataList.length; i++) {
                var data = _dataList[i];
                buffer.put(data.getMode(), 4);
                buffer.put(data.getLength(), QRUtil.getLengthInBits(data.getMode(), typeNumber) );
                data.write(buffer);
              }

              var totalDataCount = 0;
              for (var i = 0; i < rsBlocks.length; i++) {
                totalDataCount += rsBlocks[i].dataCount;
              }

              if (buffer.getLengthInBits() <= totalDataCount * 8) {
                break;
              }
            }

            _typeNumber = typeNumber;
          }

          makeImpl(false, getBestMaskPattern() );
        };

        _this.createTableTag = function(cellSize, margin) {

          cellSize = cellSize || 2;
          margin = (typeof margin == 'undefined')? cellSize * 4 : margin;

          var qrHtml = '';

          qrHtml += '<table style="';
          qrHtml += ' border-width: 0px; border-style: none;';
          qrHtml += ' border-collapse: collapse;';
          qrHtml += ' padding: 0px; margin: ' + margin + 'px;';
          qrHtml += '">';
          qrHtml += '<tbody>';

          for (var r = 0; r < _this.getModuleCount(); r += 1) {

            qrHtml += '<tr>';

            for (var c = 0; c < _this.getModuleCount(); c += 1) {
              qrHtml += '<td style="';
              qrHtml += ' border-width: 0px; border-style: none;';
              qrHtml += ' border-collapse: collapse;';
              qrHtml += ' padding: 0px; margin: 0px;';
              qrHtml += ' width: ' + cellSize + 'px;';
              qrHtml += ' height: ' + cellSize + 'px;';
              qrHtml += ' background-color: ';
              qrHtml += _this.isDark(r, c)? '#000000' : '#ffffff';
              qrHtml += ';';
              qrHtml += '"/>';
            }

            qrHtml += '</tr>';
          }

          qrHtml += '</tbody>';
          qrHtml += '</table>';

          return qrHtml;
        };

        _this.createSvgTag = function(cellSize, margin, alt, title) {

          var opts = {};
          if (typeof arguments[0] == 'object') {
            // Called by options.
            opts = arguments[0];
            // overwrite cellSize and margin.
            cellSize = opts.cellSize;
            margin = opts.margin;
            alt = opts.alt;
            title = opts.title;
          }

          cellSize = cellSize || 2;
          margin = (typeof margin == 'undefined')? cellSize * 4 : margin;

          // Compose alt property surrogate
          alt = (typeof alt === 'string') ? {text: alt} : alt || {};
          alt.text = alt.text || null;
          alt.id = (alt.text) ? alt.id || 'qrcode-description' : null;

          // Compose title property surrogate
          title = (typeof title === 'string') ? {text: title} : title || {};
          title.text = title.text || null;
          title.id = (title.text) ? title.id || 'qrcode-title' : null;

          var size = _this.getModuleCount() * cellSize + margin * 2;
          var c, mc, r, mr, qrSvg='', rect;

          rect = 'l' + cellSize + ',0 0,' + cellSize +
            ' -' + cellSize + ',0 0,-' + cellSize + 'z ';

          qrSvg += '<svg version="1.1" xmlns="http://www.w3.org/2000/svg"';
          qrSvg += !opts.scalable ? ' width="' + size + 'px" height="' + size + 'px"' : '';
          qrSvg += ' viewBox="0 0 ' + size + ' ' + size + '" ';
          qrSvg += ' preserveAspectRatio="xMinYMin meet"';
          qrSvg += (title.text || alt.text) ? ' role="img" aria-labelledby="' +
              escapeXml([title.id, alt.id].join(' ').trim() ) + '"' : '';
          qrSvg += '>';
          qrSvg += (title.text) ? '<title id="' + escapeXml(title.id) + '">' +
              escapeXml(title.text) + '</title>' : '';
          qrSvg += (alt.text) ? '<description id="' + escapeXml(alt.id) + '">' +
              escapeXml(alt.text) + '</description>' : '';
          qrSvg += '<rect width="100%" height="100%" fill="white" cx="0" cy="0"/>';
          qrSvg += '<path d="';

          for (r = 0; r < _this.getModuleCount(); r += 1) {
            mr = r * cellSize + margin;
            for (c = 0; c < _this.getModuleCount(); c += 1) {
              if (_this.isDark(r, c) ) {
                mc = c*cellSize+margin;
                qrSvg += 'M' + mc + ',' + mr + rect;
              }
            }
          }

          qrSvg += '" stroke="transparent" fill="black"/>';
          qrSvg += '</svg>';

          return qrSvg;
        };

        _this.createDataURL = function(cellSize, margin) {

          cellSize = cellSize || 2;
          margin = (typeof margin == 'undefined')? cellSize * 4 : margin;

          var size = _this.getModuleCount() * cellSize + margin * 2;
          var min = margin;
          var max = size - margin;

          return createDataURL(size, size, function(x, y) {
            if (min <= x && x < max && min <= y && y < max) {
              var c = Math.floor( (x - min) / cellSize);
              var r = Math.floor( (y - min) / cellSize);
              return _this.isDark(r, c)? 0 : 1;
            } else {
              return 1;
            }
          } );
        };

        _this.createImgTag = function(cellSize, margin, alt) {

          cellSize = cellSize || 2;
          margin = (typeof margin == 'undefined')? cellSize * 4 : margin;

          var size = _this.getModuleCount() * cellSize + margin * 2;

          var img = '';
          img += '<img';
          img += '\u0020src="';
          img += _this.createDataURL(cellSize, margin);
          img += '"';
          img += '\u0020width="';
          img += size;
          img += '"';
          img += '\u0020height="';
          img += size;
          img += '"';
          if (alt) {
            img += '\u0020alt="';
            img += escapeXml(alt);
            img += '"';
          }
          img += '/>';

          return img;
        };

        var escapeXml = function(s) {
          var escaped = '';
          for (var i = 0; i < s.length; i += 1) {
            var c = s.charAt(i);
            switch(c) {
            case '<': escaped += '&lt;'; break;
            case '>': escaped += '&gt;'; break;
            case '&': escaped += '&amp;'; break;
            case '"': escaped += '&quot;'; break;
            default : escaped += c; break;
            }
          }
          return escaped;
        };

        var _createHalfASCII = function(margin) {
          var cellSize = 1;
          margin = (typeof margin == 'undefined')? cellSize * 2 : margin;

          var size = _this.getModuleCount() * cellSize + margin * 2;
          var min = margin;
          var max = size - margin;

          var y, x, r1, r2, p;

          var blocks = {
            '██': '█',
            '█ ': '▀',
            ' █': '▄',
            '  ': ' '
          };

          var blocksLastLineNoMargin = {
            '██': '▀',
            '█ ': '▀',
            ' █': ' ',
            '  ': ' '
          };

          var ascii = '';
          for (y = 0; y < size; y += 2) {
            r1 = Math.floor((y - min) / cellSize);
            r2 = Math.floor((y + 1 - min) / cellSize);
            for (x = 0; x < size; x += 1) {
              p = '█';

              if (min <= x && x < max && min <= y && y < max && _this.isDark(r1, Math.floor((x - min) / cellSize))) {
                p = ' ';
              }

              if (min <= x && x < max && min <= y+1 && y+1 < max && _this.isDark(r2, Math.floor((x - min) / cellSize))) {
                p += ' ';
              }
              else {
                p += '█';
              }

              // Output 2 characters per pixel, to create full square. 1 character per pixels gives only half width of square.
              ascii += (margin < 1 && y+1 >= max) ? blocksLastLineNoMargin[p] : blocks[p];
            }

            ascii += '\n';
          }

          if (size % 2 && margin > 0) {
            return ascii.substring(0, ascii.length - size - 1) + Array(size+1).join('▀');
          }

          return ascii.substring(0, ascii.length-1);
        };

        _this.createASCII = function(cellSize, margin) {
          cellSize = cellSize || 1;

          if (cellSize < 2) {
            return _createHalfASCII(margin);
          }

          cellSize -= 1;
          margin = (typeof margin == 'undefined')? cellSize * 2 : margin;

          var size = _this.getModuleCount() * cellSize + margin * 2;
          var min = margin;
          var max = size - margin;

          var y, x, r, p;

          var white = Array(cellSize+1).join('██');
          var black = Array(cellSize+1).join('  ');

          var ascii = '';
          var line = '';
          for (y = 0; y < size; y += 1) {
            r = Math.floor( (y - min) / cellSize);
            line = '';
            for (x = 0; x < size; x += 1) {
              p = 1;

              if (min <= x && x < max && min <= y && y < max && _this.isDark(r, Math.floor((x - min) / cellSize))) {
                p = 0;
              }

              // Output 2 characters per pixel, to create full square. 1 character per pixels gives only half width of square.
              line += p ? white : black;
            }

            for (r = 0; r < cellSize; r += 1) {
              ascii += line + '\n';
            }
          }

          return ascii.substring(0, ascii.length-1);
        };

        _this.renderTo2dContext = function(context, cellSize) {
          cellSize = cellSize || 2;
          var length = _this.getModuleCount();
          for (var row = 0; row < length; row++) {
            for (var col = 0; col < length; col++) {
              context.fillStyle = _this.isDark(row, col) ? 'black' : 'white';
              context.fillRect(row * cellSize, col * cellSize, cellSize, cellSize);
            }
          }
        }

        return _this;
      };

      //---------------------------------------------------------------------
      // qrcode.stringToBytes
      //---------------------------------------------------------------------

      qrcode.stringToBytesFuncs = {
        'default' : function(s) {
          var bytes = [];
          for (var i = 0; i < s.length; i += 1) {
            var c = s.charCodeAt(i);
            bytes.push(c & 0xff);
          }
          return bytes;
        }
      };

      qrcode.stringToBytes = qrcode.stringToBytesFuncs['default'];

      //---------------------------------------------------------------------
      // qrcode.createStringToBytes
      //---------------------------------------------------------------------

      /**
       * @param unicodeData base64 string of byte array.
       * [16bit Unicode],[16bit Bytes], ...
       * @param numChars
       */
      qrcode.createStringToBytes = function(unicodeData, numChars) {

        // create conversion map.

        var unicodeMap = function() {

          var bin = base64DecodeInputStream(unicodeData);
          var read = function() {
            var b = bin.read();
            if (b == -1) throw 'eof';
            return b;
          };

          var count = 0;
          var unicodeMap = {};
          while (true) {
            var b0 = bin.read();
            if (b0 == -1) break;
            var b1 = read();
            var b2 = read();
            var b3 = read();
            var k = String.fromCharCode( (b0 << 8) | b1);
            var v = (b2 << 8) | b3;
            unicodeMap[k] = v;
            count += 1;
          }
          if (count != numChars) {
            throw count + ' != ' + numChars;
          }

          return unicodeMap;
        }();

        var unknownChar = '?'.charCodeAt(0);

        return function(s) {
          var bytes = [];
          for (var i = 0; i < s.length; i += 1) {
            var c = s.charCodeAt(i);
            if (c < 128) {
              bytes.push(c);
            } else {
              var b = unicodeMap[s.charAt(i)];
              if (typeof b == 'number') {
                if ( (b & 0xff) == b) {
                  // 1byte
                  bytes.push(b);
                } else {
                  // 2bytes
                  bytes.push(b >>> 8);
                  bytes.push(b & 0xff);
                }
              } else {
                bytes.push(unknownChar);
              }
            }
          }
          return bytes;
        };
      };

      //---------------------------------------------------------------------
      // QRMode
      //---------------------------------------------------------------------

      var QRMode = {
        MODE_NUMBER :    1 << 0,
        MODE_ALPHA_NUM : 1 << 1,
        MODE_8BIT_BYTE : 1 << 2,
        MODE_KANJI :     1 << 3
      };

      //---------------------------------------------------------------------
      // QRErrorCorrectionLevel
      //---------------------------------------------------------------------

      var QRErrorCorrectionLevel = {
        L : 1,
        M : 0,
        Q : 3,
        H : 2
      };

      //---------------------------------------------------------------------
      // QRMaskPattern
      //---------------------------------------------------------------------

      var QRMaskPattern = {
        PATTERN000 : 0,
        PATTERN001 : 1,
        PATTERN010 : 2,
        PATTERN011 : 3,
        PATTERN100 : 4,
        PATTERN101 : 5,
        PATTERN110 : 6,
        PATTERN111 : 7
      };

      //---------------------------------------------------------------------
      // QRUtil
      //---------------------------------------------------------------------

      var QRUtil = function() {

        var PATTERN_POSITION_TABLE = [
          [],
          [6, 18],
          [6, 22],
          [6, 26],
          [6, 30],
          [6, 34],
          [6, 22, 38],
          [6, 24, 42],
          [6, 26, 46],
          [6, 28, 50],
          [6, 30, 54],
          [6, 32, 58],
          [6, 34, 62],
          [6, 26, 46, 66],
          [6, 26, 48, 70],
          [6, 26, 50, 74],
          [6, 30, 54, 78],
          [6, 30, 56, 82],
          [6, 30, 58, 86],
          [6, 34, 62, 90],
          [6, 28, 50, 72, 94],
          [6, 26, 50, 74, 98],
          [6, 30, 54, 78, 102],
          [6, 28, 54, 80, 106],
          [6, 32, 58, 84, 110],
          [6, 30, 58, 86, 114],
          [6, 34, 62, 90, 118],
          [6, 26, 50, 74, 98, 122],
          [6, 30, 54, 78, 102, 126],
          [6, 26, 52, 78, 104, 130],
          [6, 30, 56, 82, 108, 134],
          [6, 34, 60, 86, 112, 138],
          [6, 30, 58, 86, 114, 142],
          [6, 34, 62, 90, 118, 146],
          [6, 30, 54, 78, 102, 126, 150],
          [6, 24, 50, 76, 102, 128, 154],
          [6, 28, 54, 80, 106, 132, 158],
          [6, 32, 58, 84, 110, 136, 162],
          [6, 26, 54, 82, 110, 138, 166],
          [6, 30, 58, 86, 114, 142, 170]
        ];
        var G15 = (1 << 10) | (1 << 8) | (1 << 5) | (1 << 4) | (1 << 2) | (1 << 1) | (1 << 0);
        var G18 = (1 << 12) | (1 << 11) | (1 << 10) | (1 << 9) | (1 << 8) | (1 << 5) | (1 << 2) | (1 << 0);
        var G15_MASK = (1 << 14) | (1 << 12) | (1 << 10) | (1 << 4) | (1 << 1);

        var _this = {};

        var getBCHDigit = function(data) {
          var digit = 0;
          while (data != 0) {
            digit += 1;
            data >>>= 1;
          }
          return digit;
        };

        _this.getBCHTypeInfo = function(data) {
          var d = data << 10;
          while (getBCHDigit(d) - getBCHDigit(G15) >= 0) {
            d ^= (G15 << (getBCHDigit(d) - getBCHDigit(G15) ) );
          }
          return ( (data << 10) | d) ^ G15_MASK;
        };

        _this.getBCHTypeNumber = function(data) {
          var d = data << 12;
          while (getBCHDigit(d) - getBCHDigit(G18) >= 0) {
            d ^= (G18 << (getBCHDigit(d) - getBCHDigit(G18) ) );
          }
          return (data << 12) | d;
        };

        _this.getPatternPosition = function(typeNumber) {
          return PATTERN_POSITION_TABLE[typeNumber - 1];
        };

        _this.getMaskFunction = function(maskPattern) {

          switch (maskPattern) {

          case QRMaskPattern.PATTERN000 :
            return function(i, j) { return (i + j) % 2 == 0; };
          case QRMaskPattern.PATTERN001 :
            return function(i, j) { return i % 2 == 0; };
          case QRMaskPattern.PATTERN010 :
            return function(i, j) { return j % 3 == 0; };
          case QRMaskPattern.PATTERN011 :
            return function(i, j) { return (i + j) % 3 == 0; };
          case QRMaskPattern.PATTERN100 :
            return function(i, j) { return (Math.floor(i / 2) + Math.floor(j / 3) ) % 2 == 0; };
          case QRMaskPattern.PATTERN101 :
            return function(i, j) { return (i * j) % 2 + (i * j) % 3 == 0; };
          case QRMaskPattern.PATTERN110 :
            return function(i, j) { return ( (i * j) % 2 + (i * j) % 3) % 2 == 0; };
          case QRMaskPattern.PATTERN111 :
            return function(i, j) { return ( (i * j) % 3 + (i + j) % 2) % 2 == 0; };

          default :
            throw 'bad maskPattern:' + maskPattern;
          }
        };

        _this.getErrorCorrectPolynomial = function(errorCorrectLength) {
          var a = qrPolynomial([1], 0);
          for (var i = 0; i < errorCorrectLength; i += 1) {
            a = a.multiply(qrPolynomial([1, QRMath.gexp(i)], 0) );
          }
          return a;
        };

        _this.getLengthInBits = function(mode, type) {

          if (1 <= type && type < 10) {

            // 1 - 9

            switch(mode) {
            case QRMode.MODE_NUMBER    : return 10;
            case QRMode.MODE_ALPHA_NUM : return 9;
            case QRMode.MODE_8BIT_BYTE : return 8;
            case QRMode.MODE_KANJI     : return 8;
            default :
              throw 'mode:' + mode;
            }

          } else if (type < 27) {

            // 10 - 26

            switch(mode) {
            case QRMode.MODE_NUMBER    : return 12;
            case QRMode.MODE_ALPHA_NUM : return 11;
            case QRMode.MODE_8BIT_BYTE : return 16;
            case QRMode.MODE_KANJI     : return 10;
            default :
              throw 'mode:' + mode;
            }

          } else if (type < 41) {

            // 27 - 40

            switch(mode) {
            case QRMode.MODE_NUMBER    : return 14;
            case QRMode.MODE_ALPHA_NUM : return 13;
            case QRMode.MODE_8BIT_BYTE : return 16;
            case QRMode.MODE_KANJI     : return 12;
            default :
              throw 'mode:' + mode;
            }

          } else {
            throw 'type:' + type;
          }
        };

        _this.getLostPoint = function(qrcode) {

          var moduleCount = qrcode.getModuleCount();

          var lostPoint = 0;

          // LEVEL1

          for (var row = 0; row < moduleCount; row += 1) {
            for (var col = 0; col < moduleCount; col += 1) {

              var sameCount = 0;
              var dark = qrcode.isDark(row, col);

              for (var r = -1; r <= 1; r += 1) {

                if (row + r < 0 || moduleCount <= row + r) {
                  continue;
                }

                for (var c = -1; c <= 1; c += 1) {

                  if (col + c < 0 || moduleCount <= col + c) {
                    continue;
                  }

                  if (r == 0 && c == 0) {
                    continue;
                  }

                  if (dark == qrcode.isDark(row + r, col + c) ) {
                    sameCount += 1;
                  }
                }
              }

              if (sameCount > 5) {
                lostPoint += (3 + sameCount - 5);
              }
            }
          };

          // LEVEL2

          for (var row = 0; row < moduleCount - 1; row += 1) {
            for (var col = 0; col < moduleCount - 1; col += 1) {
              var count = 0;
              if (qrcode.isDark(row, col) ) count += 1;
              if (qrcode.isDark(row + 1, col) ) count += 1;
              if (qrcode.isDark(row, col + 1) ) count += 1;
              if (qrcode.isDark(row + 1, col + 1) ) count += 1;
              if (count == 0 || count == 4) {
                lostPoint += 3;
              }
            }
          }

          // LEVEL3

          for (var row = 0; row < moduleCount; row += 1) {
            for (var col = 0; col < moduleCount - 6; col += 1) {
              if (qrcode.isDark(row, col)
                  && !qrcode.isDark(row, col + 1)
                  &&  qrcode.isDark(row, col + 2)
                  &&  qrcode.isDark(row, col + 3)
                  &&  qrcode.isDark(row, col + 4)
                  && !qrcode.isDark(row, col + 5)
                  &&  qrcode.isDark(row, col + 6) ) {
                lostPoint += 40;
              }
            }
          }

          for (var col = 0; col < moduleCount; col += 1) {
            for (var row = 0; row < moduleCount - 6; row += 1) {
              if (qrcode.isDark(row, col)
                  && !qrcode.isDark(row + 1, col)
                  &&  qrcode.isDark(row + 2, col)
                  &&  qrcode.isDark(row + 3, col)
                  &&  qrcode.isDark(row + 4, col)
                  && !qrcode.isDark(row + 5, col)
                  &&  qrcode.isDark(row + 6, col) ) {
                lostPoint += 40;
              }
            }
          }

          // LEVEL4

          var darkCount = 0;

          for (var col = 0; col < moduleCount; col += 1) {
            for (var row = 0; row < moduleCount; row += 1) {
              if (qrcode.isDark(row, col) ) {
                darkCount += 1;
              }
            }
          }

          var ratio = Math.abs(100 * darkCount / moduleCount / moduleCount - 50) / 5;
          lostPoint += ratio * 10;

          return lostPoint;
        };

        return _this;
      }();

      //---------------------------------------------------------------------
      // QRMath
      //---------------------------------------------------------------------

      var QRMath = function() {

        var EXP_TABLE = new Array(256);
        var LOG_TABLE = new Array(256);

        // initialize tables
        for (var i = 0; i < 8; i += 1) {
          EXP_TABLE[i] = 1 << i;
        }
        for (var i = 8; i < 256; i += 1) {
          EXP_TABLE[i] = EXP_TABLE[i - 4]
            ^ EXP_TABLE[i - 5]
            ^ EXP_TABLE[i - 6]
            ^ EXP_TABLE[i - 8];
        }
        for (var i = 0; i < 255; i += 1) {
          LOG_TABLE[EXP_TABLE[i] ] = i;
        }

        var _this = {};

        _this.glog = function(n) {

          if (n < 1) {
            throw 'glog(' + n + ')';
          }

          return LOG_TABLE[n];
        };

        _this.gexp = function(n) {

          while (n < 0) {
            n += 255;
          }

          while (n >= 256) {
            n -= 255;
          }

          return EXP_TABLE[n];
        };

        return _this;
      }();

      //---------------------------------------------------------------------
      // qrPolynomial
      //---------------------------------------------------------------------

      function qrPolynomial(num, shift) {

        if (typeof num.length == 'undefined') {
          throw num.length + '/' + shift;
        }

        var _num = function() {
          var offset = 0;
          while (offset < num.length && num[offset] == 0) {
            offset += 1;
          }
          var _num = new Array(num.length - offset + shift);
          for (var i = 0; i < num.length - offset; i += 1) {
            _num[i] = num[i + offset];
          }
          return _num;
        }();

        var _this = {};

        _this.getAt = function(index) {
          return _num[index];
        };

        _this.getLength = function() {
          return _num.length;
        };

        _this.multiply = function(e) {

          var num = new Array(_this.getLength() + e.getLength() - 1);

          for (var i = 0; i < _this.getLength(); i += 1) {
            for (var j = 0; j < e.getLength(); j += 1) {
              num[i + j] ^= QRMath.gexp(QRMath.glog(_this.getAt(i) ) + QRMath.glog(e.getAt(j) ) );
            }
          }

          return qrPolynomial(num, 0);
        };

        _this.mod = function(e) {

          if (_this.getLength() - e.getLength() < 0) {
            return _this;
          }

          var ratio = QRMath.glog(_this.getAt(0) ) - QRMath.glog(e.getAt(0) );

          var num = new Array(_this.getLength() );
          for (var i = 0; i < _this.getLength(); i += 1) {
            num[i] = _this.getAt(i);
          }

          for (var i = 0; i < e.getLength(); i += 1) {
            num[i] ^= QRMath.gexp(QRMath.glog(e.getAt(i) ) + ratio);
          }

          // recursive call
          return qrPolynomial(num, 0).mod(e);
        };

        return _this;
      };

      //---------------------------------------------------------------------
      // QRRSBlock
      //---------------------------------------------------------------------

      var QRRSBlock = function() {

        var RS_BLOCK_TABLE = [

          // L
          // M
          // Q
          // H

          // 1
          [1, 26, 19],
          [1, 26, 16],
          [1, 26, 13],
          [1, 26, 9],

          // 2
          [1, 44, 34],
          [1, 44, 28],
          [1, 44, 22],
          [1, 44, 16],

          // 3
          [1, 70, 55],
          [1, 70, 44],
          [2, 35, 17],
          [2, 35, 13],

          // 4
          [1, 100, 80],
          [2, 50, 32],
          [2, 50, 24],
          [4, 25, 9],

          // 5
          [1, 134, 108],
          [2, 67, 43],
          [2, 33, 15, 2, 34, 16],
          [2, 33, 11, 2, 34, 12],

          // 6
          [2, 86, 68],
          [4, 43, 27],
          [4, 43, 19],
          [4, 43, 15],

          // 7
          [2, 98, 78],
          [4, 49, 31],
          [2, 32, 14, 4, 33, 15],
          [4, 39, 13, 1, 40, 14],

          // 8
          [2, 121, 97],
          [2, 60, 38, 2, 61, 39],
          [4, 40, 18, 2, 41, 19],
          [4, 40, 14, 2, 41, 15],

          // 9
          [2, 146, 116],
          [3, 58, 36, 2, 59, 37],
          [4, 36, 16, 4, 37, 17],
          [4, 36, 12, 4, 37, 13],

          // 10
          [2, 86, 68, 2, 87, 69],
          [4, 69, 43, 1, 70, 44],
          [6, 43, 19, 2, 44, 20],
          [6, 43, 15, 2, 44, 16],

          // 11
          [4, 101, 81],
          [1, 80, 50, 4, 81, 51],
          [4, 50, 22, 4, 51, 23],
          [3, 36, 12, 8, 37, 13],

          // 12
          [2, 116, 92, 2, 117, 93],
          [6, 58, 36, 2, 59, 37],
          [4, 46, 20, 6, 47, 21],
          [7, 42, 14, 4, 43, 15],

          // 13
          [4, 133, 107],
          [8, 59, 37, 1, 60, 38],
          [8, 44, 20, 4, 45, 21],
          [12, 33, 11, 4, 34, 12],

          // 14
          [3, 145, 115, 1, 146, 116],
          [4, 64, 40, 5, 65, 41],
          [11, 36, 16, 5, 37, 17],
          [11, 36, 12, 5, 37, 13],

          // 15
          [5, 109, 87, 1, 110, 88],
          [5, 65, 41, 5, 66, 42],
          [5, 54, 24, 7, 55, 25],
          [11, 36, 12, 7, 37, 13],

          // 16
          [5, 122, 98, 1, 123, 99],
          [7, 73, 45, 3, 74, 46],
          [15, 43, 19, 2, 44, 20],
          [3, 45, 15, 13, 46, 16],

          // 17
          [1, 135, 107, 5, 136, 108],
          [10, 74, 46, 1, 75, 47],
          [1, 50, 22, 15, 51, 23],
          [2, 42, 14, 17, 43, 15],

          // 18
          [5, 150, 120, 1, 151, 121],
          [9, 69, 43, 4, 70, 44],
          [17, 50, 22, 1, 51, 23],
          [2, 42, 14, 19, 43, 15],

          // 19
          [3, 141, 113, 4, 142, 114],
          [3, 70, 44, 11, 71, 45],
          [17, 47, 21, 4, 48, 22],
          [9, 39, 13, 16, 40, 14],

          // 20
          [3, 135, 107, 5, 136, 108],
          [3, 67, 41, 13, 68, 42],
          [15, 54, 24, 5, 55, 25],
          [15, 43, 15, 10, 44, 16],

          // 21
          [4, 144, 116, 4, 145, 117],
          [17, 68, 42],
          [17, 50, 22, 6, 51, 23],
          [19, 46, 16, 6, 47, 17],

          // 22
          [2, 139, 111, 7, 140, 112],
          [17, 74, 46],
          [7, 54, 24, 16, 55, 25],
          [34, 37, 13],

          // 23
          [4, 151, 121, 5, 152, 122],
          [4, 75, 47, 14, 76, 48],
          [11, 54, 24, 14, 55, 25],
          [16, 45, 15, 14, 46, 16],

          // 24
          [6, 147, 117, 4, 148, 118],
          [6, 73, 45, 14, 74, 46],
          [11, 54, 24, 16, 55, 25],
          [30, 46, 16, 2, 47, 17],

          // 25
          [8, 132, 106, 4, 133, 107],
          [8, 75, 47, 13, 76, 48],
          [7, 54, 24, 22, 55, 25],
          [22, 45, 15, 13, 46, 16],

          // 26
          [10, 142, 114, 2, 143, 115],
          [19, 74, 46, 4, 75, 47],
          [28, 50, 22, 6, 51, 23],
          [33, 46, 16, 4, 47, 17],

          // 27
          [8, 152, 122, 4, 153, 123],
          [22, 73, 45, 3, 74, 46],
          [8, 53, 23, 26, 54, 24],
          [12, 45, 15, 28, 46, 16],

          // 28
          [3, 147, 117, 10, 148, 118],
          [3, 73, 45, 23, 74, 46],
          [4, 54, 24, 31, 55, 25],
          [11, 45, 15, 31, 46, 16],

          // 29
          [7, 146, 116, 7, 147, 117],
          [21, 73, 45, 7, 74, 46],
          [1, 53, 23, 37, 54, 24],
          [19, 45, 15, 26, 46, 16],

          // 30
          [5, 145, 115, 10, 146, 116],
          [19, 75, 47, 10, 76, 48],
          [15, 54, 24, 25, 55, 25],
          [23, 45, 15, 25, 46, 16],

          // 31
          [13, 145, 115, 3, 146, 116],
          [2, 74, 46, 29, 75, 47],
          [42, 54, 24, 1, 55, 25],
          [23, 45, 15, 28, 46, 16],

          // 32
          [17, 145, 115],
          [10, 74, 46, 23, 75, 47],
          [10, 54, 24, 35, 55, 25],
          [19, 45, 15, 35, 46, 16],

          // 33
          [17, 145, 115, 1, 146, 116],
          [14, 74, 46, 21, 75, 47],
          [29, 54, 24, 19, 55, 25],
          [11, 45, 15, 46, 46, 16],

          // 34
          [13, 145, 115, 6, 146, 116],
          [14, 74, 46, 23, 75, 47],
          [44, 54, 24, 7, 55, 25],
          [59, 46, 16, 1, 47, 17],

          // 35
          [12, 151, 121, 7, 152, 122],
          [12, 75, 47, 26, 76, 48],
          [39, 54, 24, 14, 55, 25],
          [22, 45, 15, 41, 46, 16],

          // 36
          [6, 151, 121, 14, 152, 122],
          [6, 75, 47, 34, 76, 48],
          [46, 54, 24, 10, 55, 25],
          [2, 45, 15, 64, 46, 16],

          // 37
          [17, 152, 122, 4, 153, 123],
          [29, 74, 46, 14, 75, 47],
          [49, 54, 24, 10, 55, 25],
          [24, 45, 15, 46, 46, 16],

          // 38
          [4, 152, 122, 18, 153, 123],
          [13, 74, 46, 32, 75, 47],
          [48, 54, 24, 14, 55, 25],
          [42, 45, 15, 32, 46, 16],

          // 39
          [20, 147, 117, 4, 148, 118],
          [40, 75, 47, 7, 76, 48],
          [43, 54, 24, 22, 55, 25],
          [10, 45, 15, 67, 46, 16],

          // 40
          [19, 148, 118, 6, 149, 119],
          [18, 75, 47, 31, 76, 48],
          [34, 54, 24, 34, 55, 25],
          [20, 45, 15, 61, 46, 16]
        ];

        var qrRSBlock = function(totalCount, dataCount) {
          var _this = {};
          _this.totalCount = totalCount;
          _this.dataCount = dataCount;
          return _this;
        };

        var _this = {};

        var getRsBlockTable = function(typeNumber, errorCorrectionLevel) {

          switch(errorCorrectionLevel) {
          case QRErrorCorrectionLevel.L :
            return RS_BLOCK_TABLE[(typeNumber - 1) * 4 + 0];
          case QRErrorCorrectionLevel.M :
            return RS_BLOCK_TABLE[(typeNumber - 1) * 4 + 1];
          case QRErrorCorrectionLevel.Q :
            return RS_BLOCK_TABLE[(typeNumber - 1) * 4 + 2];
          case QRErrorCorrectionLevel.H :
            return RS_BLOCK_TABLE[(typeNumber - 1) * 4 + 3];
          default :
            return undefined;
          }
        };

        _this.getRSBlocks = function(typeNumber, errorCorrectionLevel) {

          var rsBlock = getRsBlockTable(typeNumber, errorCorrectionLevel);

          if (typeof rsBlock == 'undefined') {
            throw 'bad rs block @ typeNumber:' + typeNumber +
                '/errorCorrectionLevel:' + errorCorrectionLevel;
          }

          var length = rsBlock.length / 3;

          var list = [];

          for (var i = 0; i < length; i += 1) {

            var count = rsBlock[i * 3 + 0];
            var totalCount = rsBlock[i * 3 + 1];
            var dataCount = rsBlock[i * 3 + 2];

            for (var j = 0; j < count; j += 1) {
              list.push(qrRSBlock(totalCount, dataCount) );
            }
          }

          return list;
        };

        return _this;
      }();

      //---------------------------------------------------------------------
      // qrBitBuffer
      //---------------------------------------------------------------------

      var qrBitBuffer = function() {

        var _buffer = [];
        var _length = 0;

        var _this = {};

        _this.getBuffer = function() {
          return _buffer;
        };

        _this.getAt = function(index) {
          var bufIndex = Math.floor(index / 8);
          return ( (_buffer[bufIndex] >>> (7 - index % 8) ) & 1) == 1;
        };

        _this.put = function(num, length) {
          for (var i = 0; i < length; i += 1) {
            _this.putBit( ( (num >>> (length - i - 1) ) & 1) == 1);
          }
        };

        _this.getLengthInBits = function() {
          return _length;
        };

        _this.putBit = function(bit) {

          var bufIndex = Math.floor(_length / 8);
          if (_buffer.length <= bufIndex) {
            _buffer.push(0);
          }

          if (bit) {
            _buffer[bufIndex] |= (0x80 >>> (_length % 8) );
          }

          _length += 1;
        };

        return _this;
      };

      //---------------------------------------------------------------------
      // qrNumber
      //---------------------------------------------------------------------

      var qrNumber = function(data) {

        var _mode = QRMode.MODE_NUMBER;
        var _data = data;

        var _this = {};

        _this.getMode = function() {
          return _mode;
        };

        _this.getLength = function(buffer) {
          return _data.length;
        };

        _this.write = function(buffer) {

          var data = _data;

          var i = 0;

          while (i + 2 < data.length) {
            buffer.put(strToNum(data.substring(i, i + 3) ), 10);
            i += 3;
          }

          if (i < data.length) {
            if (data.length - i == 1) {
              buffer.put(strToNum(data.substring(i, i + 1) ), 4);
            } else if (data.length - i == 2) {
              buffer.put(strToNum(data.substring(i, i + 2) ), 7);
            }
          }
        };

        var strToNum = function(s) {
          var num = 0;
          for (var i = 0; i < s.length; i += 1) {
            num = num * 10 + chatToNum(s.charAt(i) );
          }
          return num;
        };

        var chatToNum = function(c) {
          if ('0' <= c && c <= '9') {
            return c.charCodeAt(0) - '0'.charCodeAt(0);
          }
          throw 'illegal char :' + c;
        };

        return _this;
      };

      //---------------------------------------------------------------------
      // qrAlphaNum
      //---------------------------------------------------------------------

      var qrAlphaNum = function(data) {

        var _mode = QRMode.MODE_ALPHA_NUM;
        var _data = data;

        var _this = {};

        _this.getMode = function() {
          return _mode;
        };

        _this.getLength = function(buffer) {
          return _data.length;
        };

        _this.write = function(buffer) {

          var s = _data;

          var i = 0;

          while (i + 1 < s.length) {
            buffer.put(
              getCode(s.charAt(i) ) * 45 +
              getCode(s.charAt(i + 1) ), 11);
            i += 2;
          }

          if (i < s.length) {
            buffer.put(getCode(s.charAt(i) ), 6);
          }
        };

        var getCode = function(c) {

          if ('0' <= c && c <= '9') {
            return c.charCodeAt(0) - '0'.charCodeAt(0);
          } else if ('A' <= c && c <= 'Z') {
            return c.charCodeAt(0) - 'A'.charCodeAt(0) + 10;
          } else {
            switch (c) {
            case ' ' : return 36;
            case '$' : return 37;
            case '%' : return 38;
            case '*' : return 39;
            case '+' : return 40;
            case '-' : return 41;
            case '.' : return 42;
            case '/' : return 43;
            case ':' : return 44;
            default :
              throw 'illegal char :' + c;
            }
          }
        };

        return _this;
      };

      //---------------------------------------------------------------------
      // qr8BitByte
      //---------------------------------------------------------------------

      var qr8BitByte = function(data) {

        var _mode = QRMode.MODE_8BIT_BYTE;
        var _data = data;
        var _bytes = qrcode.stringToBytes(data);

        var _this = {};

        _this.getMode = function() {
          return _mode;
        };

        _this.getLength = function(buffer) {
          return _bytes.length;
        };

        _this.write = function(buffer) {
          for (var i = 0; i < _bytes.length; i += 1) {
            buffer.put(_bytes[i], 8);
          }
        };

        return _this;
      };

      //---------------------------------------------------------------------
      // qrKanji
      //---------------------------------------------------------------------

      var qrKanji = function(data) {

        var _mode = QRMode.MODE_KANJI;
        var _data = data;

        var stringToBytes = qrcode.stringToBytesFuncs['SJIS'];
        if (!stringToBytes) {
          throw 'sjis not supported.';
        }
        !function(c, code) {
          // self test for sjis support.
          var test = stringToBytes(c);
          if (test.length != 2 || ( (test[0] << 8) | test[1]) != code) {
            throw 'sjis not supported.';
          }
        }('\u53cb', 0x9746);

        var _bytes = stringToBytes(data);

        var _this = {};

        _this.getMode = function() {
          return _mode;
        };

        _this.getLength = function(buffer) {
          return ~~(_bytes.length / 2);
        };

        _this.write = function(buffer) {

          var data = _bytes;

          var i = 0;

          while (i + 1 < data.length) {

            var c = ( (0xff & data[i]) << 8) | (0xff & data[i + 1]);

            if (0x8140 <= c && c <= 0x9FFC) {
              c -= 0x8140;
            } else if (0xE040 <= c && c <= 0xEBBF) {
              c -= 0xC140;
            } else {
              throw 'illegal char at ' + (i + 1) + '/' + c;
            }

            c = ( (c >>> 8) & 0xff) * 0xC0 + (c & 0xff);

            buffer.put(c, 13);

            i += 2;
          }

          if (i < data.length) {
            throw 'illegal char at ' + (i + 1);
          }
        };

        return _this;
      };

      //=====================================================================
      // GIF Support etc.
      //

      //---------------------------------------------------------------------
      // byteArrayOutputStream
      //---------------------------------------------------------------------

      var byteArrayOutputStream = function() {

        var _bytes = [];

        var _this = {};

        _this.writeByte = function(b) {
          _bytes.push(b & 0xff);
        };

        _this.writeShort = function(i) {
          _this.writeByte(i);
          _this.writeByte(i >>> 8);
        };

        _this.writeBytes = function(b, off, len) {
          off = off || 0;
          len = len || b.length;
          for (var i = 0; i < len; i += 1) {
            _this.writeByte(b[i + off]);
          }
        };

        _this.writeString = function(s) {
          for (var i = 0; i < s.length; i += 1) {
            _this.writeByte(s.charCodeAt(i) );
          }
        };

        _this.toByteArray = function() {
          return _bytes;
        };

        _this.toString = function() {
          var s = '';
          s += '[';
          for (var i = 0; i < _bytes.length; i += 1) {
            if (i > 0) {
              s += ',';
            }
            s += _bytes[i];
          }
          s += ']';
          return s;
        };

        return _this;
      };

      //---------------------------------------------------------------------
      // base64EncodeOutputStream
      //---------------------------------------------------------------------

      var base64EncodeOutputStream = function() {

        var _buffer = 0;
        var _buflen = 0;
        var _length = 0;
        var _base64 = '';

        var _this = {};

        var writeEncoded = function(b) {
          _base64 += String.fromCharCode(encode(b & 0x3f) );
        };

        var encode = function(n) {
          if (n < 0) {
            // error.
          } else if (n < 26) {
            return 0x41 + n;
          } else if (n < 52) {
            return 0x61 + (n - 26);
          } else if (n < 62) {
            return 0x30 + (n - 52);
          } else if (n == 62) {
            return 0x2b;
          } else if (n == 63) {
            return 0x2f;
          }
          throw 'n:' + n;
        };

        _this.writeByte = function(n) {

          _buffer = (_buffer << 8) | (n & 0xff);
          _buflen += 8;
          _length += 1;

          while (_buflen >= 6) {
            writeEncoded(_buffer >>> (_buflen - 6) );
            _buflen -= 6;
          }
        };

        _this.flush = function() {

          if (_buflen > 0) {
            writeEncoded(_buffer << (6 - _buflen) );
            _buffer = 0;
            _buflen = 0;
          }

          if (_length % 3 != 0) {
            // padding
            var padlen = 3 - _length % 3;
            for (var i = 0; i < padlen; i += 1) {
              _base64 += '=';
            }
          }
        };

        _this.toString = function() {
          return _base64;
        };

        return _this;
      };

      //---------------------------------------------------------------------
      // base64DecodeInputStream
      //---------------------------------------------------------------------

      var base64DecodeInputStream = function(str) {

        var _str = str;
        var _pos = 0;
        var _buffer = 0;
        var _buflen = 0;

        var _this = {};

        _this.read = function() {

          while (_buflen < 8) {

            if (_pos >= _str.length) {
              if (_buflen == 0) {
                return -1;
              }
              throw 'unexpected end of file./' + _buflen;
            }

            var c = _str.charAt(_pos);
            _pos += 1;

            if (c == '=') {
              _buflen = 0;
              return -1;
            } else if (c.match(/^\s$/) ) {
              // ignore if whitespace.
              continue;
            }

            _buffer = (_buffer << 6) | decode(c.charCodeAt(0) );
            _buflen += 6;
          }

          var n = (_buffer >>> (_buflen - 8) ) & 0xff;
          _buflen -= 8;
          return n;
        };

        var decode = function(c) {
          if (0x41 <= c && c <= 0x5a) {
            return c - 0x41;
          } else if (0x61 <= c && c <= 0x7a) {
            return c - 0x61 + 26;
          } else if (0x30 <= c && c <= 0x39) {
            return c - 0x30 + 52;
          } else if (c == 0x2b) {
            return 62;
          } else if (c == 0x2f) {
            return 63;
          } else {
            throw 'c:' + c;
          }
        };

        return _this;
      };

      //---------------------------------------------------------------------
      // gifImage (B/W)
      //---------------------------------------------------------------------

      var gifImage = function(width, height) {

        var _width = width;
        var _height = height;
        var _data = new Array(width * height);

        var _this = {};

        _this.setPixel = function(x, y, pixel) {
          _data[y * _width + x] = pixel;
        };

        _this.write = function(out) {

          //---------------------------------
          // GIF Signature

          out.writeString('GIF87a');

          //---------------------------------
          // Screen Descriptor

          out.writeShort(_width);
          out.writeShort(_height);

          out.writeByte(0x80); // 2bit
          out.writeByte(0);
          out.writeByte(0);

          //---------------------------------
          // Global Color Map

          // black
          out.writeByte(0x00);
          out.writeByte(0x00);
          out.writeByte(0x00);

          // white
          out.writeByte(0xff);
          out.writeByte(0xff);
          out.writeByte(0xff);

          //---------------------------------
          // Image Descriptor

          out.writeString(',');
          out.writeShort(0);
          out.writeShort(0);
          out.writeShort(_width);
          out.writeShort(_height);
          out.writeByte(0);

          //---------------------------------
          // Local Color Map

          //---------------------------------
          // Raster Data

          var lzwMinCodeSize = 2;
          var raster = getLZWRaster(lzwMinCodeSize);

          out.writeByte(lzwMinCodeSize);

          var offset = 0;

          while (raster.length - offset > 255) {
            out.writeByte(255);
            out.writeBytes(raster, offset, 255);
            offset += 255;
          }

          out.writeByte(raster.length - offset);
          out.writeBytes(raster, offset, raster.length - offset);
          out.writeByte(0x00);

          //---------------------------------
          // GIF Terminator
          out.writeString(';');
        };

        var bitOutputStream = function(out) {

          var _out = out;
          var _bitLength = 0;
          var _bitBuffer = 0;

          var _this = {};

          _this.write = function(data, length) {

            if ( (data >>> length) != 0) {
              throw 'length over';
            }

            while (_bitLength + length >= 8) {
              _out.writeByte(0xff & ( (data << _bitLength) | _bitBuffer) );
              length -= (8 - _bitLength);
              data >>>= (8 - _bitLength);
              _bitBuffer = 0;
              _bitLength = 0;
            }

            _bitBuffer = (data << _bitLength) | _bitBuffer;
            _bitLength = _bitLength + length;
          };

          _this.flush = function() {
            if (_bitLength > 0) {
              _out.writeByte(_bitBuffer);
            }
          };

          return _this;
        };

        var getLZWRaster = function(lzwMinCodeSize) {

          var clearCode = 1 << lzwMinCodeSize;
          var endCode = (1 << lzwMinCodeSize) + 1;
          var bitLength = lzwMinCodeSize + 1;

          // Setup LZWTable
          var table = lzwTable();

          for (var i = 0; i < clearCode; i += 1) {
            table.add(String.fromCharCode(i) );
          }
          table.add(String.fromCharCode(clearCode) );
          table.add(String.fromCharCode(endCode) );

          var byteOut = byteArrayOutputStream();
          var bitOut = bitOutputStream(byteOut);

          // clear code
          bitOut.write(clearCode, bitLength);

          var dataIndex = 0;

          var s = String.fromCharCode(_data[dataIndex]);
          dataIndex += 1;

          while (dataIndex < _data.length) {

            var c = String.fromCharCode(_data[dataIndex]);
            dataIndex += 1;

            if (table.contains(s + c) ) {

              s = s + c;

            } else {

              bitOut.write(table.indexOf(s), bitLength);

              if (table.size() < 0xfff) {

                if (table.size() == (1 << bitLength) ) {
                  bitLength += 1;
                }

                table.add(s + c);
              }

              s = c;
            }
          }

          bitOut.write(table.indexOf(s), bitLength);

          // end code
          bitOut.write(endCode, bitLength);

          bitOut.flush();

          return byteOut.toByteArray();
        };

        var lzwTable = function() {

          var _map = {};
          var _size = 0;

          var _this = {};

          _this.add = function(key) {
            if (_this.contains(key) ) {
              throw 'dup key:' + key;
            }
            _map[key] = _size;
            _size += 1;
          };

          _this.size = function() {
            return _size;
          };

          _this.indexOf = function(key) {
            return _map[key];
          };

          _this.contains = function(key) {
            return typeof _map[key] != 'undefined';
          };

          return _this;
        };

        return _this;
      };

      var createDataURL = function(width, height, getPixel) {
        var gif = gifImage(width, height);
        for (var y = 0; y < height; y += 1) {
          for (var x = 0; x < width; x += 1) {
            gif.setPixel(x, y, getPixel(x, y) );
          }
        }

        var b = byteArrayOutputStream();
        gif.write(b);

        var base64 = base64EncodeOutputStream();
        var bytes = b.toByteArray();
        for (var i = 0; i < bytes.length; i += 1) {
          base64.writeByte(bytes[i]);
        }
        base64.flush();

        return 'data:image/gif;base64,' + base64;
      };

      //---------------------------------------------------------------------
      // returns qrcode function.

      return qrcode;
    }();

    // multibyte support
    !function() {

      qrcode.stringToBytesFuncs['UTF-8'] = function(s) {
        // http://stackoverflow.com/questions/18729405/how-to-convert-utf8-string-to-byte-array
        function toUTF8Array(str) {
          var utf8 = [];
          for (var i=0; i < str.length; i++) {
            var charcode = str.charCodeAt(i);
            if (charcode < 0x80) utf8.push(charcode);
            else if (charcode < 0x800) {
              utf8.push(0xc0 | (charcode >> 6),
                  0x80 | (charcode & 0x3f));
            }
            else if (charcode < 0xd800 || charcode >= 0xe000) {
              utf8.push(0xe0 | (charcode >> 12),
                  0x80 | ((charcode>>6) & 0x3f),
                  0x80 | (charcode & 0x3f));
            }
            // surrogate pair
            else {
              i++;
              // UTF-16 encodes 0x10000-0x10FFFF by
              // subtracting 0x10000 and splitting the
              // 20 bits of 0x0-0xFFFFF into two halves
              charcode = 0x10000 + (((charcode & 0x3ff)<<10)
                | (str.charCodeAt(i) & 0x3ff));
              utf8.push(0xf0 | (charcode >>18),
                  0x80 | ((charcode>>12) & 0x3f),
                  0x80 | ((charcode>>6) & 0x3f),
                  0x80 | (charcode & 0x3f));
            }
          }
          return utf8;
        }
        return toUTF8Array(s);
      };

    }();
    // --- vendored: qrcode-generator v1.4.4 (MIT) end ---

    // The pairing payload is URL-encoded by the Host; UTF-8 keeps a raw
    // non-ASCII host name working if one ever reaches the encoder unescaped.
    qrcode.stringToBytes = qrcode.stringToBytesFuncs['UTF-8']

    /** Quiet zone in modules required around the symbol for reliable scanning. */
    const QR_QUIET_ZONE = 4

    /**
     * Encode one string into a square module matrix.
     * @param {string} text payload to encode.
     * @returns {{ size: number, modules: Uint8Array } | null} matrix, or null when encoding fails.
     */
    function encodeQrMatrix(text) {
      if (typeof text !== 'string' || text === '') return null
      try {
        const code = qrcode(0, 'M')
        code.addData(text)
        code.make()
        const size = code.getModuleCount()
        const modules = new Uint8Array(size * size)
        for (let row = 0; row < size; row += 1) {
          for (let column = 0; column < size; column += 1) {
            if (code.isDark(row, column)) modules[row * size + column] = 1
          }
        }
        return { size, modules }
      } catch {
        return null
      }
    }

    /**
     * Build an SVG path for the dark modules, offset by the quiet zone.
     * @param {{ size: number, modules: Uint8Array }} matrix encoded matrix.
     * @param {number} quiet quiet-zone width in modules.
     * @returns {string} SVG path data.
     */
    function qrPathData(matrix, quiet) {
      const parts = []
      for (let row = 0; row < matrix.size; row += 1) {
        let column = 0
        while (column < matrix.size) {
          if (matrix.modules[row * matrix.size + column] !== 1) {
            column += 1
            continue
          }
          const start = column
          while (column < matrix.size && matrix.modules[row * matrix.size + column] === 1) column += 1
          parts.push(`M${start + quiet} ${row + quiet}h${column - start}v1h-${column - start}z`)
        }
      }
      return parts.join('')
    }

    // ------------------------------------------------------------------
    // Panel API transport
    // ------------------------------------------------------------------

    /**
     * Panel path served by the DSH Host web server (protocol §5.2). The
     * Desktop window is served from the `dsh-app://app` custom protocol and its
     * page requests are forwarded to the authenticated Host, so this relative
     * path is reachable as a plain same-origin request (no CORS at all).
     */
    const SAME_ORIGIN_PATH = '/dsh-remote/panel.json'
    /** Panel path served by the gateway's own loopback HTTP server (protocol §5.1). */
    const PANEL_PATH = '/api/v1/desktop/panel'
    const PANEL_HEADER = 'X-Dsh-Panel'
    const PANEL_FIRST_PORT = 8765
    const PANEL_PORT_COUNT = 6
    const PROBE_TIMEOUT_MS = 1200
    const REQUEST_TIMEOUT_MS = 4000
    const POLL_INTERVAL_MS = 4000

    /** Resolved panel base URL: null until located, '' means same-origin. */
    let resolvedPanelBase = null

    /**
     * Current page protocol, e.g. `file:` or `http:`.
     * @returns {string} protocol with trailing colon, or an empty string.
     */
    function pageProtocol() {
      try {
        const location = globalThis.location
        return location !== null && typeof location === 'object' && typeof location.protocol === 'string' ? location.protocol : ''
      } catch {
        return ''
      }
    }

    /**
     * Candidate transports, ordered by how the current page can reach them:
     * a `dsh-app:`/http(s) document uses the same-origin Host route first (the
     * Desktop custom-protocol forwarder authenticates it), while a `file:`
     * document has no Host route and must use the loopback gateway.
     * @returns {string[]} `''` for same-origin, otherwise absolute loopback bases.
     */
    function panelCandidateBases() {
      const absolute = []
      for (let offset = 0; offset < PANEL_PORT_COUNT; offset += 1) {
        absolute.push(`http://127.0.0.1:${PANEL_FIRST_PORT + offset}`)
      }
      return pageProtocol() === 'file:' ? [...absolute, ''] : ['', ...absolute]
    }

    /**
     * Read the gateway's error message from one JSON error body.
     * @param {unknown} payload parsed response body.
     * @returns {string | undefined} message when provided.
     */
    function errorEntityMessage(payload) {
      if (payload === null || typeof payload !== 'object') return undefined
      const error = payload.error
      if (error !== null && typeof error === 'object' && typeof error.message === 'string') return error.message
      if (typeof payload.message === 'string') return payload.message
      return undefined
    }

    /**
     * Perform one panel request with a timeout.
     * @param {string} base base URL (`''` for same-origin).
     * @param {RequestInit} init fetch options.
     * @param {number} timeoutMs timeout in milliseconds.
     * @returns {Promise<{ reached: boolean, response?: Response, data?: unknown, error?: unknown }>} request outcome.
     */
    async function panelRequest(base, init, timeoutMs) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      const timer = controller === null ? null : setTimeout(() => controller.abort(), timeoutMs)
      const sameOrigin = base === ''
      try {
        const response = await fetch(`${base}${sameOrigin ? SAME_ORIGIN_PATH : PANEL_PATH}`, {
          cache: 'no-store',
          // DSH 0.3 gates webserver routes with auth "required": the same-origin
          // panel route lives on the Host web server, so it must carry the
          // page's session cookie (the Electron shell's dsh-app forwarding
          // injects its own Host cookie regardless). The gateway is loopback
          // and needs none, so credentials stay omitted on that CORS path.
          credentials: sameOrigin ? 'same-origin' : 'omit',
          mode: sameOrigin ? 'same-origin' : 'cors',
          signal: controller === null ? undefined : controller.signal,
          ...init,
        })
        let data
        const text = await response.text()
        try {
          data = text === '' ? undefined : JSON.parse(text)
        } catch {
          data = undefined
        }
        return { reached: true, response, data }
      } catch (error) {
        return { reached: false, error }
      } finally {
        if (timer !== null) clearTimeout(timer)
      }
    }

    /**
     * Whether a parsed body looks like the desktop panel snapshot.
     * @param {unknown} value parsed response body.
     * @returns {boolean} true when the required fields are present.
     */
    function looksLikePanelSnapshot(value) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
      return typeof value.enabled === 'boolean' || Array.isArray(value.urls) || typeof value.qrPayload === 'string'
    }

    /**
     * Short label for one candidate base in diagnostics.
     * @param {string} base base URL (`''` for same-origin).
     * @returns {string} compact label.
     */
    function attemptLabel(base) {
      return base === '' ? 'same-origin' : base.replace(/^https?:\/\//u, '')
    }

    /**
     * Classify one failed fetch attempt for diagnostics.
     * @param {unknown} error thrown fetch error.
     * @returns {string} `timeout` or `fetch-failed`.
     */
    function describeFetchError(error) {
      const name = error !== null && typeof error === 'object' && typeof error.name === 'string' ? error.name : ''
      return name === 'AbortError' ? 'timeout' : 'fetch-failed'
    }

    /**
     * Locate the gateway once, probing the configured port range.
     * @returns {Promise<{ ok: true, base: string } | { ok: false, reason: string, code: string, attempts: object[] }>} base or failure detail.
     */
    async function locatePanelBase() {
      if (resolvedPanelBase !== null) return { ok: true, base: resolvedPanelBase }
      const attempts = []
      let absoluteHttpStatus
      for (const base of panelCandidateBases()) {
        const absolute = base !== ''
        const result = await panelRequest(base, { method: 'GET' }, PROBE_TIMEOUT_MS)
        if (result.reached !== true) {
          attempts.push({ base: attemptLabel(base), absolute, kind: describeFetchError(result.error) })
          continue
        }
        const status = result.response.status
        attempts.push({ base: attemptLabel(base), absolute, kind: `http-${status}` })
        if (result.response.ok === true && looksLikePanelSnapshot(result.data) === true) {
          resolvedPanelBase = base
          return { ok: true, base }
        }
        if (absolute && absoluteHttpStatus === undefined) absoluteHttpStatus = status
      }
      return {
        ok: false,
        reason: absoluteHttpStatus === undefined ? 'unreachable' : 'unsupported',
        code: absoluteHttpStatus === undefined ? 'fetch-failed' : `http-${absoluteHttpStatus}`,
        attempts,
      }
    }

    /**
     * Read one panel snapshot.
     * @returns {Promise<{ ok: true, base: string, data: object } | { ok: false, reason: string, code: string, status?: number, message?: string, attempts?: object[] }>} snapshot or failure detail.
     */
    async function readPanelSnapshot() {
      const located = await locatePanelBase()
      if (located.ok !== true) {
        return { ok: false, reason: located.reason, code: located.code, attempts: located.attempts }
      }
      const result = await panelRequest(located.base, { method: 'GET' }, REQUEST_TIMEOUT_MS)
      if (result.reached !== true) {
        resolvedPanelBase = null
        return { ok: false, reason: 'unreachable', code: describeFetchError(result.error) }
      }
      const status = result.response.status
      if (result.response.ok !== true) {
        return {
          ok: false,
          reason: status === 404 || status === 501 ? 'unsupported' : 'error',
          code: `http-${status}`,
          status,
          message: errorEntityMessage(result.data),
        }
      }
      if (looksLikePanelSnapshot(result.data) !== true) {
        resolvedPanelBase = null
        return { ok: false, reason: 'unsupported', code: 'bad-payload' }
      }
      return { ok: true, base: located.base, data: result.data }
    }

    /**
     * Send one panel action.
     * @param {string} action action name.
     * @param {object} [fields] extra body fields.
     * @returns {Promise<{ ok: true, data: unknown } | { ok: false, reason: string, code: string, status?: number, message?: string }>} action outcome.
     */
    async function postPanelAction(action, fields) {
      const located = await locatePanelBase()
      if (located.ok !== true) {
        return { ok: false, reason: located.reason, code: located.code, attempts: located.attempts }
      }
      const payload = Object.assign({ action }, fields === undefined ? {} : fields)
      const result = await panelRequest(located.base, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [PANEL_HEADER]: '1' },
        body: JSON.stringify(payload),
      }, REQUEST_TIMEOUT_MS)
      if (result.reached !== true) {
        resolvedPanelBase = null
        return { ok: false, reason: 'unreachable', code: describeFetchError(result.error) }
      }
      if (result.response.ok !== true) {
        return {
          ok: false,
          reason: 'error',
          code: `http-${result.response.status}`,
          status: result.response.status,
          message: errorEntityMessage(result.data),
        }
      }
      return { ok: true, data: result.data }
    }

    // ------------------------------------------------------------------
    // Small utilities
    // ------------------------------------------------------------------

    /**
     * Copy text through the clipboard API, with a selection fallback.
     * @param {string} text text to copy.
     * @returns {Promise<boolean>} whether the copy reported success.
     */
    async function copyText(text) {
      const value = String(text)
      try {
        const clipboard = globalThis.navigator === undefined ? undefined : globalThis.navigator.clipboard
        if (clipboard !== undefined && clipboard !== null && typeof clipboard.writeText === 'function') {
          await clipboard.writeText(value)
          return true
        }
      } catch {
        // Fall through to the selection fallback.
      }
      try {
        if (typeof document === 'undefined' || typeof document.createElement !== 'function' || document.body === null) return false
        const area = document.createElement('textarea')
        area.value = value
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.top = '-1000px'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        const copied = typeof document.execCommand === 'function' && document.execCommand('copy') === true
        area.remove()
        return copied
      } catch {
        return false
      }
    }

    /**
     * Human-readable "last active" time for one device.
     * @param {(key: string, params?: object) => string} t translate function.
     * @param {unknown} value epoch milliseconds.
     * @returns {string} localized description.
     */
    function formatLastSeen(t, value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return t('timeNever')
      const delta = Date.now() - value
      if (delta < 60_000) return t('timeJustNow')
      if (delta < 3_600_000) return t('timeMinutesAgo', { n: Math.floor(delta / 60_000) })
      if (delta < 86_400_000) return t('timeHoursAgo', { n: Math.floor(delta / 3_600_000) })
      if (delta < 7 * 86_400_000) return t('timeDaysAgo', { n: Math.floor(delta / 86_400_000) })
      try {
        return new Date(value).toLocaleDateString()
      } catch {
        return t('timeNever')
      }
    }

    /**
     * Localized description of one failed action.
     * @param {{ reason: string, status?: number, message?: string }} result failed action outcome.
     * @param {(key: string, params?: object) => string} t translate function.
     * @returns {string} message for the notice bar.
     */
    function actionFailureText(result, t) {
      if (result.reason === 'unreachable') return t('actionNetworkFailed')
      if (typeof result.status === 'number' && result.status > 0) {
        const base = t('actionFailed', { status: result.status })
        return typeof result.message === 'string' && result.message !== '' ? `${base} ${result.message}` : base
      }
      return t('actionNetworkFailed')
    }

    // ------------------------------------------------------------------
    // View helpers
    // ------------------------------------------------------------------

    /**
     * Render the host switch control (`role="switch"` + `aria-checked`).
     * @param {{ checked: boolean, disabled?: boolean, label: string, onChange: (next: boolean) => void }} props control props.
     * @returns {object} React element.
     */
    function SwitchControl(props) {
      return h('button', {
        type: 'button',
        role: 'switch',
        className: 'dshr-switch',
        'aria-checked': props.checked === true,
        'aria-label': props.label,
        disabled: props.disabled === true,
        onClick: () => {
          if (props.disabled === true) return
          props.onChange(props.checked !== true)
        },
      }, h('span', { className: 'dshr-switchThumb', 'aria-hidden': 'true' }))
    }

    /**
     * Render one notice/warning banner.
     * @param {{ tone?: string, title?: string, text: string, action?: object }} props banner props.
     * @returns {object} React element.
     */
    function Banner(props) {
      const tone = props.tone === 'warn' || props.tone === 'error' ? props.tone : 'info'
      const body = h('div', { className: 'dshr-bannerBody' },
        typeof props.title === 'string' && props.title !== '' ? h('span', { className: 'dshr-bannerTitle' }, props.title) : null,
        h('span', null, props.text),
        typeof props.detail === 'string' && props.detail !== '' ? h('span', { className: 'dshr-debug' }, props.detail) : null,
      )
      return h('div', {
        className: `dshr-banner dshr-banner-${tone}`,
        role: tone === 'error' ? 'alert' : undefined,
      }, body, props.action === undefined || props.action === null ? null : props.action)
    }

    /**
     * Render the pairing QR code as an SVG (fixed white background so it scans
     * in both themes; the code itself is artwork, not themed UI).
     * @param {{ text: string, label: string }} props code props.
     * @returns {object | null} React element, or null when encoding fails.
     */
    function QrCodeView(props) {
      const matrix = useMemo(() => encodeQrMatrix(props.text), [props.text])
      const path = useMemo(() => (matrix === null ? '' : qrPathData(matrix, QR_QUIET_ZONE)), [matrix])
      if (matrix === null) return h('span', { className: 'dshr-qrFallback' }, props.fallback)
      const dimension = matrix.size + QR_QUIET_ZONE * 2
      return h('svg', {
        className: 'dshr-qr',
        viewBox: `0 0 ${dimension} ${dimension}`,
        width: '100%',
        height: '100%',
        role: 'img',
        'aria-label': props.label,
        shapeRendering: 'crispEdges',
        focusable: 'false',
      },
      h('rect', { x: 0, y: 0, width: dimension, height: dimension, fill: '#ffffff' }),
      h('path', { d: path, fill: '#000000' }))
    }

    /** Navigation icon: a phone with a wireless arc. */
    function PhoneAccessIcon(props) {
      const size = typeof props.size === 'number' && props.size > 0 ? props.size : 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 20 20',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
        className: 'dshr-navIcon',
      },
      h('rect', { x: '4.75', y: '2.5', width: '8.5', height: '15', rx: '2' }),
      h('path', { d: 'M7.6 14.6h2.8' }),
      h('path', { d: 'M16.2 7.2a4 4 0 0 1 0 5.6' }),
      h('circle', { cx: '14.7', cy: '10', r: '0.9', fill: 'currentColor', stroke: 'none' }))
    }

    // ------------------------------------------------------------------
    // Panel styles: every color is a `--dsw-alias-*` theme token so the page
    // follows light/dark; the QR surface is the one intentional artwork color.
    // ------------------------------------------------------------------

    const PANEL_CSS = `
.dshr-section{box-sizing:border-box;display:flex;flex-direction:column;gap:12px;max-width:720px;color:var(--dsw-alias-label-primary)}
.dshr-title{margin:0;font-size:16px;font-weight:500;line-height:24px;color:var(--dsw-alias-label-primary)}
.dshr-intro{margin:0;font-size:14px;line-height:22px;color:var(--dsw-alias-label-tertiary)}
.dshr-card{box-sizing:border-box;display:flex;flex-direction:column;gap:14px;padding:14px 16px;border:.5px solid var(--dsw-alias-settings-card-stroke);background:var(--dsw-alias-settings-card-fill);border-radius:12px}
.dshr-pairCard{flex-direction:row;flex-wrap:wrap;gap:20px;align-items:flex-start}
.dshr-pairBody{display:flex;flex:1 1 240px;min-width:220px;flex-direction:column;gap:12px}
.dshr-qrBox{box-sizing:border-box;flex:0 0 auto;width:240px;height:240px;padding:8px;border:.5px solid var(--dsw-alias-border-l3);border-radius:12px;background:#ffffff;display:flex;align-items:center;justify-content:center;overflow:hidden}
.dshr-qr{display:block;width:100%;height:100%}
.dshr-qrFallback{font-size:12px;line-height:18px;text-align:center;color:#6f6f6f}
.dshr-cardTitle{margin:0;font-size:14px;font-weight:500;line-height:22px;color:var(--dsw-alias-label-primary)}
.dshr-hint{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dshr-field{display:flex;flex-direction:column;gap:6px}
.dshr-fieldLabel{font-size:12px;font-weight:500;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dshr-urlList{display:flex;flex-direction:column;gap:4px;margin:0;padding:0;list-style:none}
.dshr-urlRow{display:flex;align-items:center;gap:8px;min-width:0}
.dshr-url{flex:1;min-width:0;font-family:Consolas,'Liberation Mono',Menlo,monospace;font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.dshr-preferred{flex:none;padding:1px 6px;border:.5px solid var(--dsw-alias-border-l3);border-radius:4px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}
.dshr-tokenRow{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.dshr-tokenValue{padding:2px 8px;border-radius:6px;background:var(--dsw-alias-bg-layer-3);font-family:Consolas,'Liberation Mono',Menlo,monospace;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dshr-button{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:28px;padding:0 10px;border:none;border-radius:8px;font:inherit;font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);background:transparent;cursor:pointer;white-space:nowrap}
.dshr-button:disabled{opacity:.4;cursor:not-allowed}
.dshr-button:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}
.dshr-buttonOutline{box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l3)}
.dshr-buttonDanger{color:var(--dsw-alias-state-error-primary)}
@media (hover:hover){.dshr-buttonOutline:hover:not(:disabled),.dshr-buttonGhost:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}.dshr-buttonDanger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger)}}
.dshr-row{display:flex;align-items:flex-start;justify-content:space-between;gap:24px}
.dshr-rowDivider{padding-top:14px;border-top:.5px solid var(--dsw-alias-border-l2)}
.dshr-rowText{min-width:0}
.dshr-rowTitle{font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary)}
.dshr-rowHint{margin:4px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dshr-connections{display:inline-flex;align-items:center;gap:6px;flex:none;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}
.dshr-dot{display:inline-block;width:8px;height:8px;border-radius:50%}
.dshr-dotOn{background:var(--dsw-alias-state-success-primary)}
.dshr-dotOff{background:var(--dsw-alias-label-dimmed)}
.dshr-switch{box-sizing:border-box;position:relative;flex:0 0 auto;width:36px;height:20px;padding:2px;border:0;border-radius:999px;background:var(--dsw-alias-border-l3);cursor:pointer}
.dshr-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary)}
.dshr-switch:disabled{cursor:default;opacity:.5}
.dshr-switch:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.dshr-switchThumb{display:block;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-label-primary-foreground);transition:transform 120ms ease}
.dshr-switch[aria-checked="false"] .dshr-switchThumb{background:var(--dsw-alias-switch-thumb)}
.dshr-switch[aria-checked="true"] .dshr-switchThumb{transform:translateX(16px)}
.dshr-deviceList{display:flex;flex-direction:column;margin:0;padding:0;list-style:none}
.dshr-device{display:flex;align-items:center;gap:16px;padding:10px 0;border-top:.5px solid var(--dsw-alias-border-l2)}
.dshr-device:first-child{border-top:none;padding-top:0}
.dshr-deviceMain{flex:1;min-width:0}
.dshr-deviceName{font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshr-deviceMeta{margin:2px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
.dshr-confirmBox{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}
.dshr-confirmText{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-warn-label)}
.dshr-confirmActions{display:flex;justify-content:flex-end;gap:8px}
.dshr-banner{box-sizing:border-box;display:flex;align-items:flex-start;gap:12px;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-1)}
.dshr-bannerBody{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.dshr-bannerTitle{font-weight:500;color:var(--dsw-alias-label-primary)}
.dshr-banner-warn{border-color:var(--dsw-alias-state-warn-secondary);background:var(--dsw-alias-state-warn-tertiary);color:var(--dsw-alias-state-warn-label)}
.dshr-banner-warn .dshr-bannerTitle{color:var(--dsw-alias-state-warn-label)}
.dshr-banner-error{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.dshr-banner-info{border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform)}
.dshr-empty{display:flex;flex-direction:column;gap:10px;align-items:flex-start}
.dshr-footnote{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dshr-footnote strong{font-weight:500;color:var(--dsw-alias-label-secondary)}
.dshr-debug{margin:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-dimmed);font-family:Consolas,'Liberation Mono',Menlo,monospace;overflow-wrap:anywhere}
.dshr-navIcon{display:block}
.dshr-fallback{display:flex;flex-direction:column;gap:4px;padding:12px 0}
.dshr-fallbackTitle{font-size:14px;line-height:22px;color:var(--dsw-alias-state-error-primary)}
.dshr-fallbackText{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
`

    /** Inline `<style>` for the panel; unmounting the page removes it. */
    function PanelStyles() {
      return h('style', { 'data-dsh-remote-panel': '' }, PANEL_CSS)
    }

    // ------------------------------------------------------------------
    // The settings page
    // ------------------------------------------------------------------

    /**
     * "手机访问" settings page.
     * @param {{ t?: (key: string, params?: object) => string }} props slot props; `t` comes from the `locale` registration option.
     * @returns {object} React element.
     */
    function PhoneAccessSection(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const [snapshot, setSnapshot] = useState(null)
      const [linkState, setLinkState] = useState('loading')
      const [linkDetail, setLinkDetail] = useState(null)
      const [baseUrl, setBaseUrl] = useState(null)
      const [notice, setNotice] = useState(null)
      const [pendingKey, setPendingKey] = useState(null)
      const [copiedKey, setCopiedKey] = useState(null)
      const [confirmRegenerate, setConfirmRegenerate] = useState(false)
      const [confirmRemoveId, setConfirmRemoveId] = useState(null)
      const [reloadKey, setReloadKey] = useState(0)

      const aliveRef = useRef(true)
      const pollTimerRef = useRef(null)
      const copiedTimerRef = useRef(null)
      const pollingRef = useRef(false)

      const refreshPanel = useCallback(async () => {
        const result = await readPanelSnapshot()
        if (aliveRef.current !== true) return result
        if (result.ok === true) {
          setSnapshot(result.data)
          setBaseUrl(result.base)
          setLinkState('ready')
          setLinkDetail(null)
        } else {
          setLinkState(result.reason)
          setLinkDetail(result)
        }
        return result
      }, [])

      useEffect(() => {
        aliveRef.current = true
        let disposed = false
        const schedule = () => {
          pollTimerRef.current = setTimeout(tick, POLL_INTERVAL_MS)
        }
        const tick = async () => {
          if (disposed) return
          if (pollingRef.current === true) {
            schedule()
            return
          }
          if (typeof document !== 'undefined' && document.hidden === true) {
            schedule()
            return
          }
          pollingRef.current = true
          try {
            await refreshPanel()
          } finally {
            pollingRef.current = false
          }
          if (disposed) return
          schedule()
        }
        tick()
        const onVisibilityChange = () => {
          if (typeof document !== 'undefined' && document.hidden === true) return
          if (pollTimerRef.current !== null) {
            clearTimeout(pollTimerRef.current)
            pollTimerRef.current = null
          }
          tick()
        }
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVisibilityChange)
        }
        return () => {
          disposed = true
          aliveRef.current = false
          if (pollTimerRef.current !== null) {
            clearTimeout(pollTimerRef.current)
            pollTimerRef.current = null
          }
          if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', onVisibilityChange)
          }
          if (copiedTimerRef.current !== null) {
            clearTimeout(copiedTimerRef.current)
            copiedTimerRef.current = null
          }
        }
      }, [reloadKey, refreshPanel])

      const markCopied = (key) => {
        setCopiedKey(key)
        if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = setTimeout(() => {
          if (aliveRef.current === true) setCopiedKey(null)
        }, 1600)
      }

      const retry = () => {
        setLinkState('loading')
        setLinkDetail(null)
        setReloadKey((value) => value + 1)
      }

      const copyUrl = async (url, key) => {
        const copied = await copyText(url)
        if (aliveRef.current !== true) return
        if (copied === true) markCopied(key)
        else setNotice({ tone: 'error', text: t('copyFailed') })
      }

      const runAction = async (key, action, fields, after) => {
        setPendingKey(key)
        setNotice(null)
        try {
          const result = await postPanelAction(action, fields)
          if (aliveRef.current !== true) return
          if (result.ok !== true) {
            setNotice({ tone: 'error', text: actionFailureText(result, t) })
            if (result.reason === 'unreachable' || result.reason === 'unsupported') {
              setLinkState(result.reason)
              setLinkDetail(result)
            }
            return
          }
          if (typeof after === 'function') {
            const nextNotice = after(result.data)
            if (nextNotice !== null && nextNotice !== undefined) setNotice(nextNotice)
          }
          await refreshPanel()
        } finally {
          if (aliveRef.current === true) setPendingKey(null)
        }
      }

      const toggleEnabled = (nextEnabled) => {
        runAction('enable', 'setEnabled', { enabled: nextEnabled === true }, (data) => {
          if (data !== null && typeof data === 'object' && data.saved === false) {
            return { tone: 'warn', text: t('enableSaveFailed') }
          }
          const restartRequired = data !== null && typeof data === 'object' && data.restartRequired === true
          if (restartRequired !== true) return null
          return { tone: 'info', text: nextEnabled === true ? t('enableSaved') : t('disableSaved') }
        })
      }

      const copyFullToken = async () => {
        setNotice(null)
        setPendingKey('reveal')
        try {
          const result = await postPanelAction('revealToken')
          if (aliveRef.current !== true) return
          if (result.ok !== true) {
            setNotice({ tone: 'error', text: actionFailureText(result, t) })
            return
          }
          const payload = result.data
          const token = payload !== null && typeof payload === 'object' ? payload.token : undefined
          if (typeof token !== 'string' || token === '') {
            setNotice({ tone: 'error', text: t('tokenCopyFailed') })
            return
          }
          const copied = await copyText(token)
          if (aliveRef.current !== true) return
          if (copied === true) markCopied('token')
          else setNotice({ tone: 'error', text: t('copyFailed') })
        } finally {
          if (aliveRef.current === true) setPendingKey(null)
        }
      }

      const regenerateToken = () => {
        setConfirmRegenerate(false)
        runAction('regenerate', 'regenerateToken', undefined, () => ({ tone: 'info', text: t('tokenRegenerated') }))
      }

      const removeDevice = (deviceId) => {
        setConfirmRemoveId(null)
        runAction(`device:${deviceId}`, 'removeDevice', { deviceId }, () => ({ tone: 'info', text: t('deviceRemoved') }))
      }

      // ----------------------------------------------------------------
      // Render helpers (closures over the current snapshot)
      // ----------------------------------------------------------------

      /**
       * Compact failure diagnostics for the debug line: reason code plus how
       * many base candidates were probed (fetch-failed / timeout / http-NNN /
       * bad-payload), so a broken transport is distinguishable from a missing
       * endpoint without opening DevTools.
       */
      const failureDetailText = (detail) => {
        if (detail === null || typeof detail !== 'object') return ''
        const code = typeof detail.code === 'string' && detail.code !== '' ? detail.code : typeof detail.reason === 'string' ? detail.reason : ''
        if (code === '') return ''
        const parts = [`${t('diag')}: ${code}`]
        const attempts = Array.isArray(detail.attempts) ? detail.attempts : []
        if (attempts.length > 0) parts.push(t('probes', { n: attempts.length }))
        const first = attempts.find((attempt) => attempt !== null && typeof attempt === 'object' && attempt.absolute === true) ?? attempts[0]
        if (first !== undefined && first !== null && typeof first === 'object' && typeof first.base === 'string' && typeof first.kind === 'string') {
          parts.push(`${first.base} ${first.kind}`)
        }
        return parts.join(' · ')
      }

      const renderStatusCard = () => {
        if (linkState === 'loading') {
          return h('section', { className: 'dshr-card', key: 'status' },
            h('span', { className: 'dshr-hint' }, t('loading')))
        }
        const unsupported = linkState === 'unsupported'
        const title = unsupported ? t('unsupportedTitle') : linkState === 'unreachable' ? t('unreachableTitle') : t('loadErrorTitle')
        const hint = unsupported
          ? t('unsupportedHint')
          : linkState === 'unreachable'
            ? t('unreachableHint', { port: PANEL_FIRST_PORT })
            : linkDetail !== null && typeof linkDetail.status === 'number'
              ? t('loadErrorHint', { status: linkDetail.status })
              : t('unreachableHint', { port: PANEL_FIRST_PORT })
        return h('section', { className: 'dshr-card dshr-empty', key: 'status' },
          h('h3', { className: 'dshr-cardTitle' }, title),
          h('p', { className: 'dshr-hint' }, hint),
          failureDetailText(linkDetail) === '' ? null : h('p', { className: 'dshr-debug' }, failureDetailText(linkDetail)),
          h('button', { type: 'button', className: 'dshr-button dshr-buttonOutline', onClick: retry }, t('retry')))
      }

      const renderLinkBanner = () => {
        if (linkState === 'ready') return null
        const unsupported = linkState === 'unsupported'
        const unreachable = linkState === 'unreachable'
        const title = unsupported ? t('unsupportedTitle') : unreachable ? t('unreachableTitle') : t('loadErrorTitle')
        const text = unsupported
          ? t('unsupportedHint')
          : unreachable
            ? t('unreachableHint', { port: PANEL_FIRST_PORT })
            : linkDetail !== null && typeof linkDetail.status === 'number'
              ? t('loadErrorHint', { status: linkDetail.status })
              : t('linkErrorHint')
        return h(Banner, { key: 'link', tone: 'warn', title, text, detail: failureDetailText(linkDetail) })
      }

      const renderNotice = () => {
        if (notice === null) return null
        return h(Banner, { key: 'notice', tone: notice.tone, text: notice.text })
      }

      const renderAddresses = (urls, preferredUrl) => {
        if (urls.length === 0) return h('p', { className: 'dshr-hint' }, t('addressesEmpty'))
        return h('ul', { className: 'dshr-urlList' }, urls.map((url, index) => h('li', { className: 'dshr-urlRow', key: `${index}:${url}` },
          h('code', { className: 'dshr-url' }, url),
          url === preferredUrl ? h('span', { className: 'dshr-preferred' }, t('preferred')) : null,
          h('button', {
            type: 'button',
            className: 'dshr-button dshr-buttonOutline',
            onClick: () => { copyUrl(url, `url:${index}`) },
          }, copiedKey === `url:${index}` ? t('copied') : t('copy')))))
      }

      const renderTokenField = (tokenShort) => {
        const pending = pendingKey !== null
        return h('div', { className: 'dshr-field', key: 'token' },
          h('div', { className: 'dshr-fieldLabel' }, t('tokenTitle')),
          h('div', { className: 'dshr-tokenRow' },
            h('code', { className: 'dshr-tokenValue' }, tokenShort),
            h('button', {
              type: 'button',
              className: 'dshr-button dshr-buttonOutline',
              disabled: pending,
              onClick: () => { copyFullToken() },
            }, pendingKey === 'reveal' ? t('working') : copiedKey === 'token' ? t('copied') : t('tokenCopy')),
            h('button', {
              type: 'button',
              className: 'dshr-button dshr-buttonDanger',
              disabled: pending || confirmRegenerate === true,
              onClick: () => { setConfirmRegenerate(true) },
            }, t('tokenRegenerate'))),
          h('p', { className: 'dshr-hint' }, t('tokenHint')),
          confirmRegenerate === true
            ? h('div', { className: 'dshr-confirmBox' },
              h('p', { className: 'dshr-confirmText' }, t('tokenConfirm')),
              h('div', { className: 'dshr-confirmActions' },
                h('button', {
                  type: 'button',
                  className: 'dshr-button dshr-buttonGhost',
                  onClick: () => { setConfirmRegenerate(false) },
                }, t('cancel')),
                h('button', {
                  type: 'button',
                  className: 'dshr-button dshr-buttonDanger',
                  disabled: pending,
                  onClick: () => { regenerateToken() },
                }, t('confirm'))))
            : null)
      }

      const renderPairCard = (data) => {
        const urls = Array.isArray(data.urls) ? data.urls.filter((url) => typeof url === 'string' && url !== '') : []
        const preferredUrl = typeof data.preferredUrl === 'string' ? data.preferredUrl : urls.length > 0 ? urls[0] : null
        const qrPayload = typeof data.qrPayload === 'string' && data.qrPayload !== '' ? data.qrPayload : null
        return h('section', { className: 'dshr-card dshr-pairCard', key: 'pair' },
          h('div', { className: 'dshr-qrBox' },
            qrPayload === null
              ? h('span', { className: 'dshr-qrFallback' }, t('qrUnavailable'))
              : h(QrCodeView, { text: qrPayload, label: t('qrLabel'), fallback: t('qrUnavailable') })),
          h('div', { className: 'dshr-pairBody' },
            h('h3', { className: 'dshr-cardTitle' }, t('pairTitle')),
            h('p', { className: 'dshr-hint' }, t('pairHint')),
            h('div', { className: 'dshr-field' },
              h('div', { className: 'dshr-fieldLabel' }, t('addressesTitle')),
              renderAddresses(urls, preferredUrl)),
            renderTokenField(typeof data.tokenShort === 'string' && data.tokenShort !== '' ? data.tokenShort : '—')))
      }

      const renderAccessCard = (data) => {
        const port = typeof data.port === 'number' && data.port > 0 ? data.port : PANEL_FIRST_PORT
        const activeConnections = typeof data.activeConnections === 'number' && data.activeConnections >= 0 ? data.activeConnections : 0
        const busy = pendingKey !== null || linkState !== 'ready'
        return h('section', { className: 'dshr-card', key: 'access' },
          h('div', { className: 'dshr-row' },
            h('div', { className: 'dshr-rowText' },
              h('div', { className: 'dshr-rowTitle' }, t('enableTitle')),
              h('p', { className: 'dshr-rowHint' }, t('enableHint', { port }))),
            h(SwitchControl, {
              checked: data.enabled === true,
              disabled: busy,
              label: t('enableTitle'),
              onChange: toggleEnabled,
            })),
          h('div', { className: 'dshr-row dshr-rowDivider' },
            h('div', { className: 'dshr-rowText' },
              h('div', { className: 'dshr-rowTitle' }, t('connectionsTitle')),
              h('p', { className: 'dshr-rowHint' }, t('connectionsHint'))),
            h('span', { className: 'dshr-connections' },
              h('span', { className: `dshr-dot ${activeConnections > 0 ? 'dshr-dotOn' : 'dshr-dotOff'}`, 'aria-hidden': 'true' }),
              String(activeConnections))))
      }

      const renderDeviceRow = (device, index) => {
        const id = typeof device.id === 'string' ? device.id : `device-${index}`
        const name = typeof device.name === 'string' && device.name !== '' ? device.name : t('deviceUnknown')
        const platform = typeof device.platform === 'string' && device.platform !== '' ? device.platform : null
        const platformLabel = platform === 'android' ? 'Android' : platform === 'ios' ? 'iOS' : platform
        const address = typeof device.address === 'string' && device.address !== '' ? device.address : null
        const lastSeen = formatLastSeen(t, device.lastSeenAt)
        const meta = [platformLabel, t('deviceLastSeen', { time: lastSeen })].filter((part) => part !== null).join(' · ')
        const pending = pendingKey !== null
        return h('li', { className: 'dshr-device', key: id },
          h('div', { className: 'dshr-deviceMain' },
            h('div', { className: 'dshr-deviceName' }, name),
            h('p', { className: 'dshr-deviceMeta' }, meta),
            address === null ? null : h('p', { className: 'dshr-deviceMeta' }, t('deviceAddress', { address }))),
          confirmRemoveId === id
            ? h('div', { className: 'dshr-confirmActions' },
              h('span', { className: 'dshr-confirmText' }, t('deviceRemoveConfirm')),
              h('button', {
                type: 'button',
                className: 'dshr-button dshr-buttonGhost',
                onClick: () => { setConfirmRemoveId(null) },
              }, t('cancel')),
              h('button', {
                type: 'button',
                className: 'dshr-button dshr-buttonDanger',
                disabled: pending,
                onClick: () => { removeDevice(id) },
              }, t('confirm')))
            : h('button', {
              type: 'button',
              className: 'dshr-button dshr-buttonDanger',
              disabled: pending,
              onClick: () => { setConfirmRemoveId(id) },
            }, t('deviceRemove')))
      }

      const renderDevicesCard = (data) => {
        const devices = Array.isArray(data.devices) ? data.devices.filter((device) => device !== null && typeof device === 'object') : []
        return h('section', { className: 'dshr-card', key: 'devices' },
          h('div', { className: 'dshr-row' },
            h('h3', { className: 'dshr-cardTitle' }, t('devicesTitle')),
            h('span', { className: 'dshr-hint' }, t('devicesCount', { n: devices.length }))),
          devices.length === 0
            ? h('p', { className: 'dshr-hint' }, t('devicesEmpty'))
            : h('ul', { className: 'dshr-deviceList' }, devices.map((device, index) => renderDeviceRow(device, index))))
      }

      const renderFootnote = (data) => {
        const port = typeof data.port === 'number' && data.port > 0 ? data.port : PANEL_FIRST_PORT
        return h('p', { className: 'dshr-footnote', key: 'footnote' },
          h('strong', null, `${t('firewallTitle')} `),
          t('firewallHint', { port }))
      }

      const renderDebug = (data) => {
        const protocol = pageProtocol()
        const base = baseUrl === null
          ? t('debugDisconnected')
          : baseUrl === ''
            ? t('sameOrigin')
            : baseUrl.replace(/^https?:\/\//u, '')
        const version = typeof data.version === 'string' && data.version !== '' ? `v${data.version}` : null
        const parts = [protocol === '' ? t('unknownOrigin') : protocol, t('debugGateway'), base]
        if (version !== null) parts.push(version)
        return h('p', { className: 'dshr-debug', key: 'debug' }, parts.join(' · '))
      }

      const header = [
        h(PanelStyles, { key: 'styles' }),
        h('h2', { className: 'dshr-title', key: 'title' }, t('title')),
        h('p', { className: 'dshr-intro', key: 'intro' }, t('intro')),
      ]

      if (snapshot === null) {
        return h('div', { className: 'dshr-section', 'data-dsh-remote-panel': 'loading' },
          header,
          renderNotice(),
          renderStatusCard())
      }

      const data = snapshot
      return h('div', { className: 'dshr-section', 'data-dsh-remote-panel': 'ready' },
        header,
        renderLinkBanner(),
        renderNotice(),
        renderPairCard(data),
        renderAccessCard(data),
        renderDevicesCard(data),
        renderFootnote(data),
        renderDebug(data))
    }

    // ------------------------------------------------------------------
    // Failure containment: a render error or a missing slot stays visible
    // instead of turning the settings page into a blank column.
    // ------------------------------------------------------------------

    /** Renders the panel, keeping a render crash inside a readable card. */
    class PanelErrorBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error) {
        reportPanelFailure('render', error)
      }

      render() {
        if (this.state.error !== null) {
          const message = this.state.error instanceof Error
            ? `${this.state.error.name}: ${this.state.error.message}`
            : String(this.state.error)
          return h('div', { className: 'dshr-section' },
            h(PanelStyles, null),
            h('div', { className: 'dshr-fallback' },
              h('div', { className: 'dshr-fallbackTitle' }, '手机访问面板渲染失败 / DSH Remote panel failed to render'),
              h('p', { className: 'dshr-fallbackText' }, '诊断 / diagnostics:'),
              h('p', { className: 'dshr-debug' }, message)))
        }
        return this.props.children
      }
    }

    /** The real settings page, wrapped so one render crash cannot blank the slot. */
    function PanelEntry(props) {
      useEffect(() => {
        markPanelStage('panel-rendered')
      }, [])
      return h(PanelErrorBoundary, null, h(PhoneAccessSection, props))
    }

    /**
     * Canary row on the General settings page. Renders nothing when the real
     * page registered in time; otherwise it makes the failure visible (and
     * repeats the recorded stage) instead of leaving the user with no trace.
     */
    function FallbackRow() {
      const [visible, setVisible] = useState(false)
      useEffect(() => {
        const timer = setTimeout(() => {
          if (panelDiagnostics.sectionRegistered !== true || panelDiagnostics.failed === true) setVisible(true)
        }, 2500)
        return () => clearTimeout(timer)
      }, [])
      if (visible !== true) return null
      const detail = panelDiagnostics.error === null
        ? panelDiagnostics.stage
        : `${panelDiagnostics.stage} · ${panelDiagnostics.error}`
      return h('div', { className: 'dshr-fallback' },
        h(PanelStyles, null),
        h('div', { className: 'dshr-fallbackTitle' }, '手机访问面板未生效 / DSH Remote panel is not registered'),
        h('p', { className: 'dshr-fallbackText' }, '请把下面这行诊断信息发给开发者 / Send the line below to the developer:'),
        h('p', { className: 'dshr-debug' }, `diagnostics: ${detail}`))
    }

    /**
     * Register the page, its navigation icon, and the failure canaries.
     * @param {object} ctx client plugin context.
     * @returns {void}
     */
    function apply(ctx) {
      markPanelStage('apply')
      const watchdog = setTimeout(() => {
        if (panelDiagnostics.sectionRegistered === true) return
        try {
          console.error(`[dsh-remote] settings.section registration did not run within 8s (stage=${panelDiagnostics.stage}${panelDiagnostics.error === null ? '' : `, error=${panelDiagnostics.error}`})`)
        } catch {
          // Console mirroring must never break the plugin.
        }
      }, 8000)
      if (typeof watchdog === 'object' && watchdog !== null && typeof watchdog.unref === 'function') watchdog.unref()

      // Canary first: it only needs the framework slot service, so it still
      // reports a later failure of the locale or section setup.
      try {
        ctx.slots.inject('settings.general.item', () => ctx.slots.register({
          name: 'settings.general.item',
          id: 'dsh-remote-status',
          order: 30,
        }, FallbackRow))
        markPanelStage('canary-installed')
      } catch (error) {
        reportPanelFailure('canary', error)
      }

      try {
        const t = ctx.locale.bind(NS)
        markPanelStage('locale-bound')
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-remote: panel dictionaries')
        panelDiagnostics.localeRegistered = true
        markPanelStage('locale-registered')
        ctx.slots.inject('settings.section', () => {
          const dispose = ctx.slots.register({
            name: 'settings.section',
            id: 'dsh-remote',
            order: 50,
            label: () => t('nav'),
            locale: NS,
          }, PanelEntry)
          panelDiagnostics.sectionRegistered = true
          markPanelStage('section-registered')
          return dispose
        })
        markPanelStage('section-waiting')
        ctx.slots.inject('settings.section.icon', () => {
          const dispose = ctx.slots.register({
            name: 'settings.section.icon',
            id: 'dsh-remote',
            order: 50,
          }, PhoneAccessIcon)
          panelDiagnostics.iconRegistered = true
          markPanelStage('icon-registered')
          return dispose
        })
        markPanelStage('icon-waiting')
      } catch (error) {
        reportPanelFailure('apply-register', error)
      }
    }

    return {
      inject: ['slots', 'locale'],
      apply,
    }
    }
  },
})
