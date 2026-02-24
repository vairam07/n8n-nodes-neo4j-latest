const { src, dest } = require('gulp');

const DIST = 'dist';

function copyIcons() {
  return src('nodes/**/*.{png,svg}').pipe(dest(DIST + '/nodes'));
}

exports['build:icons'] = copyIcons;
