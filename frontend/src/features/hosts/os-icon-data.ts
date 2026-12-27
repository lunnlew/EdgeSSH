import {
  siAlmalinux,
  siAlpinelinux,
  siApple,
  siArchlinux,
  siCentos,
  siDebian,
  siFedora,
  siFreebsd,
  siKalilinux,
  siLinux,
  siOpensuse,
  siRedhat,
  siRockylinux,
  siUbuntu,
} from 'simple-icons/icons';

export interface OsIconBrand {
  hex: string;
  path: string;
}

export interface OsIconBrands {
  linux: Record<string, OsIconBrand>;
  darwin: OsIconBrand;
  freebsd: OsIconBrand;
  windows: OsIconBrand;
}

export const OS_ICON_BRANDS: OsIconBrands = {
  linux: {
    almalinux: siAlmalinux,
    alpine: siAlpinelinux,
    arch: siArchlinux,
    centos: siCentos,
    debian: siDebian,
    fedora: siFedora,
    kali: siKalilinux,
    'opensuse-leap': siOpensuse,
    'opensuse-tumbleweed': siOpensuse,
    opensuse: siOpensuse,
    rhel: siRedhat,
    rocky: siRockylinux,
    ubuntu: siUbuntu,
    linux: siLinux,
  },
  darwin: siApple,
  freebsd: siFreebsd,
  windows: {
    hex: '0078D4',
    path: 'M0 3.45 9.75 2.1v9.4H0V3.45Zm10.83-1.5L24 0v11.5H10.83V1.95ZM0 12.58h9.75v9.32L0 20.55v-7.97Zm10.83 0H24V24l-13.17-1.87v-9.55Z',
  },
};
