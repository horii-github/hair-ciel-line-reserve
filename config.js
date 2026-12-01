// 公開してよい設定だけを置く（トークンなどの秘密の情報はGASのスクリプトプロパティに置く）
window.HAIR_CIEL_CONFIG = {
  // GASのWebアプリURL（呼び出しにはLINEのIDトークンが必要）
  apiUrl: 'https://script.google.com/macros/s/AKfycbzdoKlpwmkBZqAlTdI5eb3OM_TM36tDx5mc19Y9IYwcjMwV7p0thr7RRJAfre7WYEMg/exec',
  // ミニアプリのLIFF ID（エンドポイントURLの ?env= で切り替える）
  liffIds: {
    dev: '2012891111-uIcBKpE3',
    review: '2012891112-m0A10PKp',
    prod: '2012891113-08sRCl3d',
  },
};
