# FrpCluster 路 闆嗙兢鎺у埗闈㈡澘

鐢ㄤ簬缁熶竴绠＄悊**绗笁鏂?frps / frpc 闆嗙兢**鐨?Web 闈㈡澘锛屾敮鎸佺洿鎺?API 鎺ュ叆銆佹壒閲忕撼绠°€佹壒閲忚繍缁寸紪鎺掍笌鍏ㄩ摼璺綉缁滄嫇鎵戝彲瑙嗗寲銆?
閲囩敤 **Bun 鍏ㄦ爤涓€浣撳寲鏋舵瀯**锛氬墠鍚庣鍏辩敤涓€涓?`package.json`銆佷竴浠?`bun.lock`锛涘紑鍙戜笌鐢熶骇閮芥槸**鍗曡繘绋嬨€佸崟绔彛**锛堥粯璁?`18765`锛夛紝鍚庣 Express 鍚屾椂鎻愪緵 `/api/v1` 涓庢墭绠″墠绔〉闈€?
![Runtime](https://img.shields.io/badge/Bun-1.4+-fbf0df) ![Frontend](https://img.shields.io/badge/React-18-61dafb) ![Storage](https://img.shields.io/badge/Storage-SQLite(WAL)-044a64)

---

## 鍔熻兘鎬昏

### 1. 绗笁鏂?frps / frpc 鐩存帴鎺ュ叆锛堟贩鍚堟帴鍏ユā寮忥級
- **绾師鐢?API 鐩磋繛锛堥粯璁わ紝鏃犱镜鍏ワ級**锛氬彧闇€鐩爣 frp 宸插紑鍚?`webServer`锛圖ashboard / Admin锛夛紝濉啓绠＄悊鍦板潃銆佺敤鎴峰悕涓庡瘑鐮佸嵆鍙紝鍚庣浠ｄ负璇锋眰锛堜笉鍙楁祻瑙堝櫒璺ㄥ煙闄愬埗锛夛紝鏀寔 HTTPS 鑷鍚嶈烦杩囨牎楠屼笌璇锋眰瓒呮椂銆?- **鑷姩鍏煎 FRP 鏂版棫鎺ュ彛**锛?  - 鍏煎鏃х増 `{ code: 200, msg: "..." }` 鍖呰鍜屾柊鐗堢洿鎺ヨ繑鍥?JSON / 鏂囨湰銆?  - 鍏煎 `snake_case` 涓?`camelCase` 瀛楁銆乣v1` 浠ｇ悊鎸夌被鍨嬫煡璇笌 `v2` 鍒嗛〉鎺ュ彛锛坄pageSize=200` 鑷姩缈婚〉锛屽吋瀹规柊鐗?`spec`/`status.phase` 缁撴瀯涓?V1 `conf` 缁撴瀯锛夈€?  - 鍏煎 `clientID` 瀹㈡埛绔爣璇嗭紙FRP v0.67+锛夊強瀹㈡埛绔湪绾?鍗忚淇℃伅銆?- **frps 鍘熺敓渚ц兘鍔?*锛氭湇鍔¤繍琛屽弬鏁般€佽繛鎺ユ暟銆佺疮璁℃祦閲忋€佸叏閮?8 绉嶅崗璁紙鍚?`stcp` / `sudp` / `xtcp` / `tcpmux`锛変唬鐞嗗垪琛ㄤ笌涓婁笅琛屾祦閲忋€佸鎴风鍒楄〃锛堝湪绾?绂荤嚎/IP/涓绘満鍚?鐗堟湰/鍗忚锛夈€佹竻鐞嗙绾夸唬鐞嗭紙`DELETE /api/proxies?status=offline`锛夈€?- **frpc 鍘熺敓渚ц兘鍔?*锛氫唬鐞嗚繍琛岀姸鎬併€佽鍙?鍐欏叆 `frpc.toml`銆佺儹鍔犺浇锛坄/api/reload`锛夈€佷紭闆呭仠姝紙`/api/stop`锛夛紝浠ュ強 **Store 鍔ㄦ€佷唬鐞?*锛堝/鏌?鏀?鍒?`/api/store/proxies`锛屾敮鎸佸叏閮?8 绉嶅崗璁紝鍚?`stcp`/`sudp`/`xtcp` 鐨?`secretKey` 涓?`allowUsers`锛屾棤闇€閲嶅惎锛夈€?- **STCP / SUDP / XTCP 涓?Visitor锛堣闂锛夊畬鏁存敮鎸?*锛?  - **鍗忚瀛楁鍏煎**锛氬畬鏁磋瘑鍒笌涓嬪彂 `stcp`锛堝姞瀵?TCP锛夈€乣sudp`锛堝姞瀵?UDP锛夈€乣xtcp`锛圥2P 鎵撴礊锛夊強 `tcpmux`锛涜嚜鍔ㄤ粠 `frpc.toml` 琛ラ綈 `/api/status` 涓嶈繑鍥炵殑 `secretKey`/`allowUsers`/`customDomains` 绛夊瓧娈靛苟鍚堝苟 Store 閰嶇疆锛堜笌 frp 鍘熺敓 Aggregator 涓€鑷达細鍚屽悕 Store 浼樺厛浜庢枃浠堕厤缃級銆?  - **Visitor 鍙岄€氶亾绠＄悊**锛堣妭鐐硅鎯呮柊澧炪€孷isitor 璁块棶绔€嶉〉绛撅紝鎷撴墤 Inspector 鍚屾灞曠ず锛夛細
    1. **Store 鍔ㄦ€佷笅鍙?*锛氶€氳繃 `/api/store/visitors` 鍦ㄧ嚎澧?鏌?鏀?鍒狅紝鍏嶉噸杞藉嵆鏃剁敓鏁堬紙鏀寔鏂扮増 frp锛夈€?    2. **鍐欏叆閰嶇疆鏂囦欢 TOML**锛氱粨鏋勫寲鍐欏叆 `frpc.toml` 鐨?`[[visitors]]`锛堣嚜鍔ㄦ媿骞充负 TOML 瑕佹眰鐨勬墎骞冲瓧娈碉級锛屽啓鍏ュ墠鑷姩澶囦唤骞惰Е鍙?`/api/reload` 鐑姞杞解€斺€?*鏃犻渶寮€鍚?Store锛屽吋瀹规墍鏈?frpc 鐗堟湰**銆?  - **涓€閿厤瀵?*锛氬湪鍔犲瘑浠ｇ悊琛岀偣鍑婚挜鍖欏浘鏍囧嵆鍙敓鎴愰濉ソ `type`銆乣serverName`锛堣嚜鍔ㄥ墺绂?濉厖 `serverUser`锛変笌 `secretKey` 鐨?Visitor 琛ㄥ崟锛涘瘑閽ュ湪鍒楄〃涓粯璁ゆ帺鐮佹樉绀猴紝鏀寔鏌ョ湅涓庡鍒讹紝瀹¤鏃ュ織缁濅笉璁板綍瀵嗛挜鏄庢枃銆?- **鍙€?SSH 鎵樼锛堣ˉ榻?frps 鍐欒兘鍔涳級**锛氶厤缃?SSH 涓绘満銆佸瘑鐮?绉侀挜銆侀厤缃矾寰勩€乻ystemd 鏈嶅姟鍚嶅悗锛屽彲瀹夊叏璇诲彇/淇敼 `frps.toml`銆佽嚜鍔ㄥ浠借繙绔枃浠躲€侀噸鍚?`frps` / `frpc` 鏈嶅姟銆傚懡浠ゆā鏉夸弗鏍肩櫧鍚嶅崟鏍￠獙锛屼笉鍋氫换鎰忓懡浠ら€忎紶銆?- **SSH 涓€閿儴缃?frps / frpc 骞惰嚜鍔ㄧ撼绠?*锛氬湪銆岃妭鐐硅祫婧愭睜 鈫?SSH 閮ㄧ讲銆嶄腑濉啓 SSH 杩炴帴銆佺洰鏍囩増鏈€佺鍙ｄ笌 webServer 鍑嵁锛屽彲鍏堥瑙?TOML 涓庝笅杞藉湴鍧€锛屽啀涓€閿湪杩滅 Linux锛坰ystemd锛変富鏈哄畬鎴愬彂甯冨寘涓嬭浇鏍￠獙銆佷簩杩涘埗瀹夎銆侀厤缃啓鍏ワ紙鏃ф枃浠惰嚜鍔ㄥ浠斤級銆乻ystemd 鍗曞厓娉ㄥ唽涓庢湇鍔″惎鍔紱閮ㄧ讲鎴愬姛鍚庤嚜鍔ㄦ帰娴嬬鐞嗘帴鍙ｅ苟鎸?endpoint 鍐欏叆/鏇存柊闈㈡澘鑺傜偣锛堝姞瀵嗕繚瀛?SSH 涓?API 鍑嵁锛沠rpc 鍙€夋嫨涓婃父 frps 鑷姩濉厖 `serverAddr`/`serverPort`锛屼篃鍙叧闂嚜鍔ㄧ撼绠′粎鎵ц閮ㄧ讲锛夈€傛敮鎸佽嚜瀹氫箟鐗堟湰銆丆PU 鏋舵瀯涓庝笅杞藉湴鍧€妯℃澘銆?
### 2. 鎵归噺鎺ュ叆
- **CSV / JSON 鎵归噺瀵煎叆**锛氭敮鎸佹枃浠朵笂浼犳垨鐩存帴绮樿创锛涘垎缁勶紙`group`锛夊彲閫夛紝鐣欑┖褰掑叆榛樿璧勬簮姹狅紝涔熷彲鑷姩鎸夊悕绉板垱寤轰笉瀛樺湪鐨勫垎缁勶紱鏀寔鎸?endpoint 鎴?`(鍒嗙粍, 鍚嶇О)` upsert銆佸苟鍙戦鎺㈡祴杩為€氭€с€佽烦杩囦笉鍙揪鏂拌妭鐐癸紱鎻愪緵 CSV锛堝甫 Excel BOM锛変笌 JSON 妯℃澘涓嬭浇銆?- **浠?frps 鑷姩鍙戠幇 frpc 骞舵壒閲忕撼绠★紙闅ч亾鐩磋繛浼樺厛锛?*锛氶粯璁?*涓嶅啀鍙栧鎴风涓婃姤鐨勫姩鎬佸叕缃?IP锛坄clientIP`锛?*鎷肩鐞嗗湴鍧€锛岃€屾槸璇嗗埆璇ュ鎴风鍦?frps 涓婃寚鍚戞湰鍦?webServer锛堥粯璁?`:7400` 鎴栬嚜瀹氫箟绔彛锛屾垨鏄庣‘鍛藉悕涓?`frpc-admin`/`webserver`锛夌殑 `tcp`/`http`/`https` 闅ч亾锛岀敓鎴?`http://<frps鍏ュ彛>:<remotePort>` 鎴?`http(s)://<鍩熷悕>[:vhost绔彛]` 鐩磋繛鍦板潃锛涙敮鎸佽鐩?frps 瀵瑰鍏ュ彛鍦板潃銆佹湰鍦?webServer 绔彛銆傞粯璁ゅ彧鍕鹃€夈€屽湪绾?+ 闅ч亾鍦ㄧ嚎 + 缁?frps 鐩磋繛銆嶇殑瀹㈡埛绔紱鏅€?SSH/RDP/涓氬姟闅ч亾涓嶄細琚璁ゆ垚绠＄悊绔紱鎵句笉鍒扮鐞嗛毀閬撶殑瀹㈡埛绔湴鍧€鐣欑┖銆佷笉榛樿鍕鹃€夛紙鍙墜鍔ㄥ～鍐呯綉/VPN 鍦板潃锛夈€備篃鍙樉寮忓垏鎹€岃嚜瀹氫箟鍦板潃妯℃澘銆嶏紙鏀寔 `{{frpsHost}}`銆乣{{adminPort}}`銆乣{{clientIP}}`銆乣{{hostname}}`銆乣{{clientID}}`銆乣{{webServerPort}}`锛夛紝鍚?`{{clientIP}}` 鐨勮涓嶉粯璁ゅ嬀閫夊苟缁欏嚭鍏綉椋庨櫓鎻愮ず銆傛敮鎸佹帴鍏ュ墠銆岄妫€鎵€閫夎繛閫氭€с€嶃€侀粯璁ゅ紑鍚€屼笉鍙揪鏂拌妭鐐硅嚜鍔ㄨ烦杩囥€嶏紙`skipUnreachable`锛岃嚜鍔ㄦ竻鐞嗘帰娴嬪け璐ョ殑鏂拌妭鐐癸級锛屽苟鑷姩閫忎紶 `upstreamNodeId` 鍏宠仈涓婃父 frps銆?
### 3. 鎵归噺杩愮淮缂栨帓锛?5 绉嶅姩浣滐級
| 鍔ㄤ綔 | 閫傜敤瀵硅薄 | 閫氶亾 | 椋庨櫓 |
| --- | --- | --- | --- |
| `node.check` 杩為€氬贰妫€ | frps / frpc | API | 浣?|
| `node.sync` 鐘舵€佷笌鎷撴墤鍚屾 | frps / frpc | API | 浣?|
| `frpc.reload` 鐑姞杞介厤缃?| frpc | Admin API | 涓?|
| `frpc.stop` 浼橀泤鍋滄 frpc | frpc | Admin API | 楂?|
| `proxy.create` 鎵归噺涓嬪彂 Store 浠ｇ悊锛堟敮鎸佸叏閮?8 绉嶅崗璁級 | frpc (Store) | Store API | 涓?|
| `proxy.update` 鎵归噺鏇存柊 Store 浠ｇ悊锛堝惈瀵嗛挜/allowUsers锛?| frpc (Store) | Store API | 涓?|
| `proxy.delete` 鎵归噺鍒犻櫎 Store 浠ｇ悊 | frpc (Store) | Store API | 楂?|
| `visitor.create` 鎵归噺涓嬪彂 Store Visitor锛坰tcp/sudp/xtcp锛?| frpc (Store) | Store Visitor API | 涓?|
| `visitor.update` 鎵归噺鏇存柊 Store Visitor | frpc (Store) | Store Visitor API | 涓?|
| `visitor.delete` 鎵归噺鍒犻櫎 Store Visitor | frpc (Store) | Store Visitor API | 楂?|
| `config.merge` TOML 鐗囨娣卞悎骞朵笅鍙戯紙proxies/visitors 鎸夊悕鍚堝苟锛?| frps (SSH) / frpc (API) | TOML 鍚堝苟 + 鍐欓厤缃?| 楂?|
| `config.replace` 鏁翠唤 TOML 閰嶇疆鏇挎崲 | frps (SSH) / frpc (API) | 鍐欏墠澶囦唤 | 楂?|
| `service.restart` 閲嶅惎 systemd 鏈嶅姟 | 寮€鍚?SSH 鐨勮妭鐐?| SSH | 楂?|
| `frp.upgrade` 鎵归噺鍗囩骇 frp 鐗堟湰 | 宸茬撼绠′笖寮€鍚?SSH 鐨?frps / frpc | SSH 涓嬭浇鍙戝竷鍖?+ 鏇挎崲浜岃繘鍒?| 楂?|
| `frps.clearOffline` 娓呯悊绂荤嚎浠ｇ悊 | frps | API | 浣?|

鎵归噺寮曟搸鑳藉姏锛?- **鑳藉姏棰勬锛圥reflight锛?*锛氭彁鍓嶆爣鍑哄洜绫诲瀷涓嶇銆丼tore 鏈紑鍚€佹湭閰?SSH銆乀OML/妯℃澘璇硶閿欒鑰屼笉鍙墽琛岀殑鐩爣鍙婂師鍥犮€?- **鎵归噺鍗囩骇 frp锛坄frp.upgrade`锛?*锛氫粎瀵归潰鏉垮凡绾崇涓斿紑鍚?SSH 鎵樼鐨勮妭鐐圭敓鏁堬紙鏈撼绠＄殑鍙戠幇瀹㈡埛绔垨鏈紑鍚?SSH 鐨勮妭鐐规棤娉曞鐞嗭紝棰勬鑷姩璺宠繃锛夈€傞€氳繃 SSH 鑷姩鎺㈡祴 Linux 涓?CPU 鏋舵瀯銆佸畾浣?systemd `ExecStart` 鎴?PATH 涓殑 frpc/frps 浜岃繘鍒讹紝涓嬭浇瀵瑰簲鐗堟湰鍙戝竷鍖咃紙鏀寔 `downloadBaseUrl` 闀滃儚妯℃澘锛夛紝鍦ㄧ洰鏍囩洰褰曟牎楠屾柊鐗?`--version` 鍚庡浠芥棫鏂囦欢骞跺師瀛愭浛鎹紱寮€鍚?`restart` 鏃堕噸鍚湇鍔″苟妫€鏌?active锛岄噸鍚垨鐗堟湰鏍￠獙澶辫触鑷姩鍥炴粴鏃т簩杩涘埗銆?- **Dry-run 棰勬紨**锛氫笉鍙戦€佷换浣曞啓璇锋眰锛屽彧杩斿洖姣忓彴鐩爣瀹為檯娓叉煋鍚庣殑浠ｇ悊鍙傛暟/閰嶇疆琛ヤ竵渚涚‘璁ゃ€?- **鍙傛暟鍖栨ā鏉?*锛氬悕绉般€乣serverName`銆乣secretKey` 鏀寔 `{{nodeName}}`銆乣{{clientId}}`銆乣{{index}}`銆乣{{index0}}`锛涗唬鐞?`remotePort` 鏀寔鎸夌洰鏍囬€掑锛坄portStep`锛夛紝Visitor 鐨?`bindPort` 榛樿 `portStep=0`锛堝悇鏈哄櫒鐩戝惉鐩稿悓鏈湴绔彛锛屼篃鍙姝ラ暱閫掑锛夛紱鑷姩鐢熸垚涓ユ牸鍗曞崗璁潡宓屽 `ProxyDefinition` / `VisitorDefinition`銆?- **瀹夊叏鐨?`config.merge` 鏁扮粍鍚堝苟**锛歚proxies` 涓?`visitors` 榛樿鎸?`name` 閫愰」鍚堝苟鏇存柊锛堜繚鐣欐湭淇敼瀛楁涓庡叾浣欐潯鐩紝涓嶄細鍙啓涓€涓?`[[proxies]]` 灏辨妸鐜版湁闅ч亾鍏ㄩ儴鍐叉帀锛夛紱鏀寔鏉＄洰鍐呭啓 `__delete = true` 鎸夊悕鍒犻櫎锛屾垨 `mergeListByName: false` 鎭㈠鏁寸粍瑕嗙洊銆傛湭寮€鍚?Store 鐨?frpc 涔熷彲閫氳繃瀹冩壒閲忎笅鍙?`[[proxies]]`锛坰tcp锛夋垨 `[[visitors]]`銆?- **鎵ц鎺у埗**锛氬苟鍙戞睜锛?鈥?0锛夈€佽秴鏃躲€佸け璐ラ噸璇曪紙0鈥? 娆★級銆侀亣閿欏嵆鍋溿€佷腑閫斿彇娑堛€佸け璐ラ」涓€閿噸璇曘€?- **澶囦唤涓庡洖婊?*锛氭瘡娆″啓閰嶇疆鍓嶈惤 SQLite 澶囦唤锛岃妭鐐硅鎯呭彲涓€閿洖婊氾紱杩滅 SSH 鍐欏叆鍚屾椂鐢熸垚 `.bak-<鏃堕棿鎴?` 鏂囦欢銆?
### 4. 缃戠粶鎷撴墤鍥?- 鎸夊彲閫夊垎缁勶紙鍚粯璁よ祫婧愭睜锛夋吵閬撳睍绀?**鍏綉鍏ュ彛 鈫?frps 鏈嶅姟绔?鈫?frpc 瀹㈡埛绔?鈫?鍐呯綉鏄犲皠鏈嶅姟** 鍥涘眰鎷撴墤锛涜法鍒嗙粍 frpc 鑷姩璺熼殢鐪熷疄涓婃父 frps 鎵€鍦ㄦ吵閬撹繛绾裤€?- **鏈洿绠″鎴风鑷姩琛ュ叏**锛氬嵆浣垮彧鎺ュ叆浜?frps锛屼篃浼氶€氳繃 `/api/clients` 鎶婅 frps 涓嬭繛鐫€鐨勭涓夋柟 frpc 鐢诲埌鍥句笂锛堟爣鈥滄湭鐩寸鈥濓紝鍙毀閬撶洿杩炵殑闄勨€滈毀閬撳彲鐩磋繛鈥濆窘鏍囷級锛屽彲鍦ㄥ浘涓婄洿鎺ヤ竴閿濉撼绠★紙鍚屾牱鍙濉?frps 绠＄悊闅ч亾鍦板潃锛屾棤闅ч亾鏃朵笉棰勫～鍔ㄦ€佸叕缃?IP锛夈€?- 瀹炴椂鐘舵€侀厤鑹层€佹祦閲忛€熺巼鏍囩銆侀摼璺祦鍔ㄥ姩鐢汇€侀摼璺仛鐒︼紙涓婁笅娓搁珮浜€佸叾浣欐贰鍑猴級銆佷粎鐪嬪紓甯搞€侀殣钘忔湇鍔¤妭鐐广€佹悳绱㈠畾浣嶃€佹嫋鎷借嚜瀹氫箟甯冨眬銆丮iniMap 涓?**PNG 瀵煎嚭**銆?- 鐐瑰嚮鑺傜偣鎵撳紑渚ц竟 Inspector 鏌ョ湅闅ч亾绔彛涓庣姸鎬侊紙鍚?STCP/鍔犲瘑鍏变韩璇存槑銆乂isitor 鎽樿鍒楄〃涓庣洿鎺ユ柊澧?Visitor锛夛紝鍙洿鎺ョ儹鍔犺浇銆佹竻鐞嗙绾夸唬鐞嗐€佸揩閫熸柊澧炴槧灏勬垨鎵撳紑瀹屾暣鑺傜偣璇︽儏銆?
### 6. 闈㈡澘鏁版嵁閰嶇疆瀵煎叆瀵煎嚭锛圝SON / YAML锛?- 鍦ㄣ€岀郴缁熻缃?鈫?闈㈡澘鏁版嵁閰嶇疆瀵煎叆瀵煎嚭銆嶅彲灏嗛潰鏉胯嚜韬殑**鍒嗙粍銆佽妭鐐规帴鍏ラ厤缃笌绯荤粺璁剧疆**瀵煎嚭涓?JSON 鎴?YAML 鏂囦欢锛屼篃鍙笂浼犳枃浠舵垨绮樿创鍐呭瀵煎叆锛涗笉鍖呭惈婕旂ず娌欑鏁版嵁銆佺敤鎴疯处鍙枫€佸璁℃棩蹇椼€佸憡璀︿笌杩愯鎸囨爣銆?- 瀵煎嚭榛樿涓嶅寘鍚妭鐐圭鐞嗗瘑鐮佷笌 SSH 鍑嵁锛涚鐞嗗憳鍙樉寮忓嬀閫夈€屽寘鍚瘑鐮佷笌 SSH 绉侀挜銆嶄互鏄庢枃瀵煎嚭锛堝墠绔笌鍚庣鍧囨牎楠屼粎 admin 鍙敤锛夛紝渚夸簬璺ㄩ潰鏉垮畬鏁磋縼绉汇€?- 瀵煎叆閲囩敤澧為噺鍚堝苟锛氬垎缁勬寜鍚嶇О銆佽妭鐐规寜 `(endpoint, kind)` 鎴?`(鍒嗙粍, 鍚嶇О)` 鍖归厤鏇存柊锛屼笉瀛樺湪鍒欐柊寤猴紙寮曠敤涓嶅瓨鍦ㄧ殑鍒嗙粍鑷姩鍒涘缓锛宍upstreamNode` 鎸夊悕绉拌В鏋愪笂娓?frps锛夛紝涓嶄細鍒犻櫎鐜版湁鑺傜偣锛涙湭鎻愪緵鐨勫瓧娈典笌宸叉湁鍑嵁淇濇寔涓嶅彉銆傛敮鎸併€岄婕旀牎楠屻€嶏紙dry-run 浜嬪姟鍥炴粴锛屼粎杩斿洖缁熻涓庢槑缁嗭級鍚庡啀姝ｅ紡瀵煎叆锛岀郴缁熻缃粎绠＄悊鍛樺彲瀵煎叆銆?- 瀵煎叆缁撴灉灞曠ず鍒嗙粍/鑺傜偣鏂板銆佹洿鏂般€佸け璐ョ粺璁″強閫愭潯澶辫触/璺宠繃鍘熷洜锛屽苟鍐欏叆瀹¤鏃ュ織 `panel_config.export` / `panel_config.import`銆?
### 7. 杩愮淮瀹夊叏涓庝紒涓氱壒鎬?- 瑙掕壊鏉冮檺锛歚admin`锛堢鐞嗗憳锛? `operator`锛堣繍缁达級/ `viewer`锛堝彧璇伙級銆?- 瀵嗙爜浣跨敤 `scrypt` 鍔犵洂鍝堝笇锛涚櫥褰曚护鐗?HMAC-SHA256 绛惧悕锛汬ttpOnly Cookie + SameSite + 鑷畾涔夎姹傚ご CSRF 鏍￠獙锛屽吋瀹?Bearer Token锛涚櫥褰曞け璐ラ檺娴併€?- 鑺傜偣绠＄悊瀵嗙爜涓?SSH 绉侀挜鍧囦娇鐢?**AES-256-GCM 鍔犲瘑钀藉簱**锛孉PI 鍝嶅簲鍙繑鍥?`hasPassword` / `hasSshSecret`銆?- SSRF 闃叉姢锛氫粎鍏佽 HTTP/HTTPS锛屾嫤鎴簯鍏冩暟鎹湴鍧€ `169.254.169.254`锛岀姝㈣窡闅?HTTP 閲嶅畾鍚戯紝瓒呮椂涓庡搷搴斾綋闄愬埗銆?- 鍚庡彴瀹氭椂閲囬泦锛堥粯璁?15 绉掞級銆丼QLite 鏃跺簭鎸囨爣鐣欏瓨銆佺绾?闄嶇骇鍛婅鑷姩鐢熸垚涓庢仮澶嶃€佸憡璀︾‘璁ゃ€佸叏閲忔搷浣滃璁℃棩蹇椼€丼SE 瀹炴椂鎺ㄩ€併€?
---

## 蹇€熷紑濮嬶紙鏈湴锛?
鐜瑕佹眰锛?*Bun >= 1.2**锛堟帹鑽?Bun 1.4+锛岀洿鎺ヤ娇鐢?Bun 鍘熺敓鎵ц TypeScript 涓庡唴缃?`node:sqlite`锛屾棤闇€瀹夎 Node銆丟o 鎴栫嫭绔嬫暟鎹簱锛夈€?
```bash
bun install
bun run dev
```

- 鎵撳紑 **`http://localhost:18765`** 鍗冲彲锛堝墠绔〉闈€乂ite HMR 鐑洿鏂般€乣/api/v1` 鎺ュ彛涓?SSE 鍏ㄩ儴鍦ㄥ悓涓€涓繘绋嬨€佸悓涓€涓鍙ｏ級銆?- Bun 浼氳嚜鍔ㄨ鍙栭」鐩牴鐩綍鐨?`.env` 鏂囦欢锛堝彲澶嶅埗 `.env.example` 涓?`.env` 淇敼閰嶇疆锛夈€?
鏈湴棣栨鍚姩榛樿璐﹀彿锛?- 鐢ㄦ埛鍚嶏細`admin`
- 瀵嗙爜锛歚admin123`锛堝彲鍦ㄥ惎鍔ㄥ墠閫氳繃鐜鍙橀噺 `ADMIN_USER` / `ADMIN_PASSWORD` 鎸囧畾锛屼粎棣栨寤哄簱鐢熸晥锛涚櫥褰曞悗鍙湪銆岀郴缁熻缃?鈫?淇敼瀵嗙爜銆嶄慨鏀癸級

### 鐢熶骇妯″紡杩愯

```bash
bun run build      # 浣跨敤 Vite 鏋勫缓鍓嶇鍒?dist/client
bun run start      # 浠?NODE_ENV=production 鐢?Bun 鐩存帴杩愯鍚庣锛屽悓涓€杩涚▼鎵樼鍓嶇涓?API锛堢鍙?18765锛?```

### 浣跨敤 Docker Compose

```bash
# 鐢熶骇鐜璇峰厛璁剧疆寮哄瘑鐮佷笌瀵嗛挜锛堝彲鍐欏叆 .env锛?# PANEL_SECRET=<鑷冲皯 32 浣嶉殢鏈哄瓧绗︿覆>
# ADMIN_PASSWORD=<绠＄悊鍛樺己瀵嗙爜>
docker compose up -d --build
```

璁块棶 `http://localhost:18765`銆係QLite 鏁版嵁淇濆瓨鍦?`frpcluster-data` 鍗蜂腑銆?
---

## 绗笁鏂?frp 渚ч厤缃噯澶?
### frps锛堟湇鍔＄锛?寮€鍚?Dashboard `webServer` 鍚庡嵆鍙闈㈡澘鐩存帴鐩戞帶涓庡彂鐜板鎴风锛?
```toml
bindPort = 7000

webServer.addr = "0.0.0.0"
webServer.port = 7500
webServer.user = "admin"
webServer.password = "your-strong-dashboard-password"
```

鑻ラ渶瑕侀潰鏉跨洿鎺ヤ慨鏀?`frps.toml` 鎴栭噸鍚?frps锛屽湪銆屾帴鍏ヨ妭鐐?鈫?SSH 鎵樼銆嶄腑棰濆濉啓璇ヤ富鏈虹殑 SSH 杩炴帴淇℃伅銆乣configPath`锛堝 `/etc/frp/frps.toml`锛変笌 `serviceName`锛堝 `frps`锛夈€備娇鐢?`useSudo` 鏃惰纭繚瀵瑰簲 SSH 鐢ㄦ埛宸查厤缃?`NOPASSWD` sudo銆?
### frpc锛堝鎴风锛?寮€鍚?Admin `webServer`锛屽己鐑堝缓璁悓鏃堕厤缃?`clientID` 涓?`[store]`锛?
```toml
serverAddr = "your-frps.example.com"
serverPort = 7000
clientID = "shop-shanghai-01"

webServer.addr = "0.0.0.0"   # 鑻ヤ粎鏈満绠＄悊鍙繚鎸?127.0.0.1 骞堕€氳繃 SSH 闅ч亾/鏄犲皠鏆撮湶缁欓潰鏉?webServer.port = 7400
webServer.user = "admin"
webServer.password = "your-strong-admin-password"

[store]
path = "./store.json"
```

> **瀹夊叏鎻愮ず**锛氫笉瑕佸皢 7500 / 7400 鐩存帴鏆撮湶鍒板叕缃戙€傛帹鑽愪娇鐢ㄥ唴缃戝湴鍧€銆乂PN銆佸牎鍨掓満鎴栧畨鍏ㄧ粍 IP 鐧藉悕鍗曡闈㈡澘鍚庣璁块棶銆傝嫢閫氳繃 frps 闅ч亾绾崇 frpc锛堜緥濡?`[[proxies]]` 鐢?`type = "tcp"` 鎶婃湰鍦?`127.0.0.1:7400` 鏄犲皠鍒?frps 鐨勬煇涓?`remotePort`锛夛紝闈㈡澘杩炴帴鐨勬槸 `http://<frps鍦板潃>:<remotePort>`鈥斺€旇涓?`webServer` 閰嶇疆寮哄瘑鐮侊紝骞跺湪 frps 瀹夊叏缁?闃茬伀澧欎腑浠呮斁琛岄潰鏉垮嚭鍙?IP 璁块棶璇ユ槧灏勭鍙ｏ紝閬垮厤绠＄悊绔彛瀵瑰叏缃戝紑鏀俱€俧rpc 鐨?Store锛堝惈 `/api/store/proxies` 涓?`/api/store/visitors`锛変粎鍦ㄩ厤缃簡 `store.path` 鏃跺紑鏀撅紙`store.json` 纾佺洏鏂囦欢鏈韩涓烘墎骞?JSON锛岃€?Store HTTP API 鏀跺彂宓屽 `ProxyDefinition`/`VisitorDefinition`锛岄潰鏉垮凡鑷姩澶勭悊杞崲锛夛紱鏂囦欢鍐呴潤鎬佷唬鐞嗘垨 Visitor 涔熷彲鐩存帴鍦ㄨ妭鐐硅鎯呫€屼唬鐞嗛毀閬?/ Visitor 璁块棶绔€嶉€夋嫨銆屽啓鍏ラ厤缃枃浠?TOML銆嶇鐞嗭紝鏃犻渶 Store銆?
### STCP / SUDP / XTCP 鍔犲瘑浠ｇ悊涓?Visitor 閰嶇疆璇存槑

`stcp` / `sudp` / `xtcp` 涓?`tcp`/`udp` 鏈€澶х殑鍖哄埆鏄細**涓嶅湪 frps 涓婂紑鏀惧叕缃戠鍙?*锛岃€屾槸鐢辨寔鏈夌浉鍚?`secretKey` 鐨?**Visitor锛堣繍琛屽湪鍙︿竴鍙?frpc 涓婏級**涓诲姩杩炴帴璁块棶銆傚吀鍨嬮儴缃插彧闇€涓ょ鍚勯厤涓€娈碉紙TOML 涓瓧娈靛繀椤?*骞抽摵**锛屼笉鑳藉祵濂?`[proxies.stcp]`锛夛細

琚闂 frpc锛堟毚闇插唴缃戞湇鍔★紝濡?RDP 3389锛夛細
```toml
[[proxies]]
name = "secret-rdp"
type = "stcp"          # 鎴?sudp / xtcp
localIP = "127.0.0.1"
localPort = 3389
secretKey = "{{SECRET_4obcwpm4}}"
allowUsers = ["alice"] # 鍙€夛細闄愬埗鍏佽璁块棶鐨勭敤鎴?```

璁块棶绔?frpc锛堝湪鏈満鐩戝惉 `13389`锛屼笟鍔¤繛鎺?`127.0.0.1:13389` 鍗冲彲璁块棶瀵圭 3389锛夛細
```toml
[[visitors]]
name = "visit-secret-rdp"
type = "stcp"          # 蹇呴』涓庡绔唬鐞?type 涓€鑷?serverName = "secret-rdp" # 瀵圭浠ｇ悊鍚嶏紙鑻ュ绔甫 user 鍓嶇紑鍙彟閰?serverUser锛?secretKey = "{{SECRET_4obcwpm4}}" # 蹇呴』涓庡绔?secretKey 瀹屽叏涓€鑷?bindAddr = "127.0.0.1"
bindPort = 13389
```

XTCP 鐨?Visitor 杩樺彲閫夊～ `protocol = "quic"`锛堟垨 `"kcp"`锛夈€乣keepTunnelOpen = true`銆乣fallbackTo`銆乣maxRetriesAnHour` 绛夊瓧娈碉紝闈㈡澘琛ㄥ崟宸插唴缃繖浜涢€夐」銆傛帹鑽愬伐浣滄祦锛?1. 鍦ㄨ璁块棶绔?frpc銆屼唬鐞嗛毀閬?鈫?鏂板浠ｇ悊銆嶉€?`stcp`/`sudp`/`xtcp` 涓嬪彂鍔犲瘑浠ｇ悊锛圫tore 鎴栭厤缃枃浠跺潎鍙級銆?2. 鍒拌闂 frpc銆孷isitor 璁块棶绔?鈫?鏂板 Visitor銆嶏紙鎴栫敤鎵归噺涓績銆屾壒閲忎笅鍙?Store Visitor銆?銆屽悎骞朵笅鍙?TOML 鐗囨銆嶉璁句竴閿壒閲忎笅鍙戯級閰嶇疆瀵瑰簲 Visitor銆?3. 闈㈡澘浼氳嚜鍔ㄦ嫤鎴祵濂?`[proxies.<type>]` 瀛愯〃銆佺己澶?`serverName`/`bindPort` 绛夐潪娉?TOML锛岄伩鍏嶇儹鍔犺浇澶辫触銆?
---

## 鎵归噺瀵煎叆瀛楁璇存槑

CSV 琛ㄥご锛堝悓鏃跺吋瀹归儴鍒嗕腑鏂囧埆鍚嶏級锛?
```csv
kind,name,endpoint,username,password,group,serverAddr,serverPort,clientId,tags,tlsSkipVerify,sshHost,sshPort,sshUser,sshPassword,configPath,serviceName
frps,hk-frps-01,http://203.0.113.10:7500,admin,pass123,娴峰鍔犻€?,,,"娴峰,楠ㄥ共",false,,,,,,
frpc,hk-edge-01,http://10.1.1.11:7400,admin,pass123,,hk-frps.example.com,7000,edge-01,"闂ㄥ簵,Windows",false,,,,,,
```

`group` 鍒楀彲鏁村垪鐪佺暐鎴栫暀绌猴紙涓婁緥绗簩琛岀暀绌哄嵆褰掑叆銆岄粯璁よ祫婧愭睜銆嶏級锛屼篃鍏煎鏃ц〃澶?`cluster` 鎴栦腑鏂?`鍒嗙粍` / `闆嗙兢`銆備篃鍙洿鎺ュ鍏ヤ粎鍚?`kind,name,endpoint,username,password` 鐨勭簿绠€ CSV锛沠rpc 寤鸿琛ュ厖 `serverAddr` / `serverPort` / `clientId` 浠ヨ幏寰楁洿鍑嗙‘鐨勬嫇鎵戣繛绾裤€?
---

## 鐜鍙橀噺

瑙?`.env.example`锛?
| 鍙橀噺 | 榛樿鍊?| 璇存槑 |
| --- | --- | --- |
| `PORT` / `HOST` | `18765` / `0.0.0.0` | 鏈嶅姟鐩戝惉鍦板潃 |
| `PANEL_SECRET` | 鑷姩鐢熸垚骞舵寔涔呭寲鍒?`DATA_DIR/.panel-key` | 浼氳瘽绛惧悕瀵嗛挜锛涚敓浜у缓璁樉寮忚缃?|
| `ADMIN_USER` / `ADMIN_PASSWORD` | `admin` / `admin123` | 棣栨鍒濆鍖栫鐞嗗憳璐﹀彿 |
| `DATA_DIR` / `DB_PATH` | `./data` | SQLite 鏁版嵁搴撲笌瀵嗛挜鐩綍 |
| `POLL_INTERVAL_SEC` | `15` | 榛樿閲囬泦鍛ㄦ湡锛堢锛夛紝杩愯涓彲鍦ㄨ缃〉淇敼 |
| `METRICS_RETENTION_HOURS` | `72` | 鏃跺簭鏍锋湰淇濈暀灏忔椂鏁?|
| `SEED_DEMO` | `true` | 棣栨鍚姩鏄惁鍐欏叆婕旂ず娌欑 |

---

## 璧勬簮姹犱笌鍙€夊垎缁?
鎵€鏈夎妭鐐归粯璁ゅ綊鍏ュ悓涓€涓唴缃€?*榛樿璧勬簮姹?*銆嶏細鎺ュ叆鑺傜偣鏃?*鏃犻渶閫夋嫨鍒嗙粍**锛屾嫇鎵戙€佹€昏涓庡垪琛ㄧ洿鎺ュ洿缁曟暣浣撹祫婧愭睜鍜岀湡瀹炵殑 `frps 鈫?frpc` 杩炴帴鍏崇郴缁勭粐銆傚彧鏈夊湪闇€瑕佹寜涓氬姟鎴栫敤閫旂瓫閫夋椂锛屾墠鍙€夊垱寤恒€屽垎缁勩€嶏細

- 鍒嗙粍鍙槸闈炲繀濉殑閫昏緫鏍囩锛?*涓嶅啀鍖哄垎鐢熶骇/棰勫彂/杈圭紭鎴栧湴鍩?*锛堢幆澧冦€佸湴鍩熺瓑淇℃伅鍙敤鑺傜偣 `tags` 琛ㄨ揪锛夈€?- 鍗曚釜鎺ュ叆銆佹壒閲忓鍏ユ椂鐣欑┖鍒嗙粍鍗冲綊鍏ラ粯璁よ祫婧愭睜锛涙寚瀹氱殑鏂板垎缁勫悕鍦ㄦ壒閲忓鍏ユ椂浼氳嚜鍔ㄥ垱寤恒€?- 榛樿璧勬簮姹犱笉鍙垹闄ゃ€佷笉鍙噸鍛藉悕锛涜В鏁ｈ嚜瀹氫箟鍒嗙粍鏃跺彲鐢?`DELETE /api/v1/clusters/:id?moveToDefault=true` 灏嗙粍鍐呰妭鐐硅嚜鍔ㄨ縼鍥為粯璁よ祫婧愭睜銆?
## 婕旂ず娌欑璇存槑

榛樿棣栨鍚姩鍐欏叆 3 涓彲閫夊垎缁勶紙鍗庝笢鏍稿績鍒嗙粍銆佸崕鍗楅棬搴楀垎缁勩€佹捣澶栧姞閫熷垎缁勶紝浠呯敤浜庢紨绀哄垎缁勭瓫閫変笌娉抽亾鏁堟灉锛夈€? 涓?frps銆?8 涓撼绠?frpc锛屽苟鍦?frps 瀹㈡埛绔笂鎶ヤ腑闄勫甫鑻ュ共鈥滄湭鐩寸鈥濆鎴风锛?
- 鎵€鏈夋紨绀鸿妭鐐?endpoint 褰㈠ `demo://...` 骞跺甫 `婕旂ず娌欑` 鏍囪瘑锛?*缁濅笉鍙戝嚭澶栭儴缃戠粶璇锋眰**銆?- 婕旂ず鑺傜偣鏈夋寔缁彉鍖栫殑涓婁笅琛屾祦閲忎笌杩炴帴鏁般€佸巻鍙?6 灏忔椂鎸囨爣鏇茬嚎銆佺绾?闄嶇骇鏍锋湰銆丼tore 鍔ㄦ€佸鍒犳敼銆乀OML 璇诲啓澶囦唤銆佹壒閲忎换鍔℃墽琛岋紝鍧囧彲鍦ㄦ矙绠变腑鐪熷疄鎿嶄綔骞剁湅鍒扮姸鎬佸彉鍖栥€?- 鍦ㄣ€岀郴缁熻缃?鈫?婕旂ず娌欑绠＄悊銆嶄腑鍙竴閿噸缃紨绀虹姸鎬佹垨绉婚櫎鍏ㄩ儴婕旂ず鑺傜偣锛涗篃鍙缃?`SEED_DEMO=false` 鍏抽棴鍒濆婕旂ず鏁版嵁銆?
---

## GitHub Actions 鏋勫缓涓庡彂鐗?
宸ヤ綔娴佹枃浠讹細`.github/workflows/build-desktop.yml`锛岀敤浜庢瀯寤?Tauri 妗岄潰鍙墽琛屾枃浠朵笌瀹夎鍖咃細

- **PR锛坄main`锛?*锛氳繍琛?`bun run typecheck`銆乣bun run test`銆乣bun run build:client` 涓?`cargo check --workspace --locked`锛屼粎鍋氱紪璇戞鏌ワ紝涓嶆墦鍖呫€佷笉鍙戠増銆?- **鎺ㄩ€?`v*` 鏍囩锛堝 `v1.0.0`锛?*锛氬厛閫氳繃缂栬瘧妫€鏌ワ紝鍐嶅苟琛屾瀯寤哄洓涓钩鍙颁骇鐗╋紝鑷姩鍒涘缓 GitHub Release 骞朵笂浼犲畨瑁呭寘銆丼HA-256 鏍￠獙鍜岋紱鍚屾椂鎵撳寘鐗堟湰鍙蜂細鍚屾涓烘爣绛剧増鏈紙`v1.0.0` 鈫?`1.0.0`锛夈€?- **Actions 椤甸潰鎵嬪姩瑙﹀彂锛坄Run workflow`锛?*锛?  - 涓嶅～ `release_tag`锛氬彧鏋勫缓骞舵妸浜х墿涓婁紶鍒版湰娆¤繍琛岀殑 **Artifacts**锛堜繚鐣?14 澶╋級銆?  - 濉啓 `release_tag`锛堝 `v1.0.1` 鎴?`1.0.1`锛夛細鏋勫缓瀹屾垚鍚庤嚜鍔ㄥ垱寤哄搴旀爣绛惧拰 GitHub Release 骞朵笂浼犱骇鐗┿€?
鍚勫钩鍙版瀯寤轰骇鐗╋細

| 骞冲彴 | 浜х墿 | 璇存槑 |
| --- | --- | --- |
| Windows x64 | `FrpCluster_<鐗堟湰>_x64-setup.exe` | NSIS 瀹夎鍖咃紙鎺ㄨ崘锛夛紝鑷姩寮曞瀹夎缂哄け鐨?WebView2 |
| Windows x64 | `FrpCluster_<鐗堟湰>_windows-x64-portable.exe` | 鍏嶅畨瑁呭崟鏂囦欢鐗?`frpcluster.exe`锛岄渶绯荤粺宸叉湁 WebView2 Runtime |
| macOS Apple Silicon | `FrpCluster_<鐗堟湰>_aarch64.dmg` | 鏈仛 Apple 寮€鍙戣€呯鍚?鍏瘉锛岄娆￠渶銆屽彸閿?鈫?鎵撳紑銆嶆垨鎵ц `sudo xattr -cr /Applications/FrpCluster.app` |
| macOS Intel | `FrpCluster_<鐗堟湰>_x64.dmg` | 鍚屼笂锛圛ntel 鑺墖锛?|
| Linux x86_64 | `FrpCluster_<鐗堟湰>_amd64.AppImage` | 鍗曟枃浠跺彲鎵ц绋嬪簭锛宍chmod +x` 鍚庣洿鎺ヨ繍琛?|
| Linux x86_64 | `FrpCluster_<鐗堟湰>_amd64.deb` | Debian / Ubuntu 瀹夎鍖咃紝`sudo apt install ./<鏂囦欢>.deb` |

鏈湴 Windows 鎵撳寘鍛戒护锛堥渶 Rust stable銆丮SVC Build Tools銆乄ebView2銆丅un 1.4+锛夛細

```bash
bun install --frozen-lockfile
bun run build:desktop   # 绛変环浜?tauri build --bundles nsis
# 浜х墿浣嶄簬 target/release/bundle/nsis/ 涓?target/release/frpcluster.exe
```

> 娉ㄦ剰锛歊ust workspace 涓?`src-tauri`銆乣crates`銆乣Cargo.lock` 鍧囧凡鎻愪氦鏃讹紝CI 鎵嶄細鏋勫缓妗岄潰鐗堬紱鎵撳寘鐗堟湰閰嶇疆浣嶄簬 `src-tauri/tauri.conf.json`銆?
## 娴嬭瘯涓庨獙璇?
```bash
bun run typecheck   # 鍓嶅悗绔?TypeScript 绫诲瀷妫€鏌?bun run test        # bun test锛氬崟鍏冧笌 API 闆嗘垚娴嬭瘯锛堝唴缃湰鍦?mock 绗笁鏂?frps/frpc锛屾棤闇€鐪熷疄 frp 浜岃繘鍒讹級
bun run build       # 鍓嶇鐢熶骇鏋勫缓
bun run verify      # 浠ヤ笂鍏ㄩ儴渚濇鎵ц

# 閽堝杩愯涓殑鏈嶅姟鍋氬啋鐑熸祴璇曪紙榛樿鎵?http://127.0.0.1:18765锛?bun run smoke

# 娴忚鍣ㄧ鍒扮娴嬭瘯锛堜娇鐢ㄦ湰鏈?Chrome/Edge 涓?playwright-core锛屾棤闇€涓嬭浇娴忚鍣級
# 浼氬厛妫€鏌ョ櫥褰曘€佹€昏銆佹嫇鎵戙€佽妭鐐硅鎯呫€佹壒閲忛妫€銆佷綔涓氬垪琛ㄣ€佸璁′笌娴呰壊涓婚锛屾埅鍥句繚瀛樺湪 test-results/
bun run test:e2e
```

## 鐩綍缁撴瀯锛堝崟鍖呭叏鏍堬級

```text
shared/             鍓嶅悗绔叡浜?DTO 绫诲瀷
server/             Express 鍚庣锛氳璇併€丼QLite銆丗RP 閫傞厤鍣ㄣ€丼SH銆佹壒閲忓紩鎿庛€佹嫇鎵戙€佺洃鎺т笌闈欐€佹墭绠?src/                React 鍓嶇锛氭€昏銆佹嫇鎵戙€佽妭鐐广€佹壒閲忎腑蹇冦€佸璁°€佽缃?scripts/dev.ts      涓€浣撳寲寮€鍙戝叆鍙ｏ紙鍗曡繘绋嬪崟绔彛鎸傝浇 Express API + Vite middlewareMode HMR锛?scripts/smoke.mjs   閽堝杩愯鏈嶅姟鐨勭鍒扮鍐掔儫娴嬭瘯
docs/               璁捐鏂囨。銆佸疄鏂借鍒掍笌鍓嶅悗绔?API 濂戠害
Dockerfile          鍩轰簬 oven/bun 鐨勫叏鏍堜竴浣撳寲闀滃儚鏋勫缓
docker-compose.yml  涓€閿鍣ㄧ紪鎺?```

