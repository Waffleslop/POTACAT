! MSK144 oracle harness (#685): drives WSJT-X's own mskrtd and genmsk_128_90
! so CI can compare POTACAT's C port (lib/msk144) with the upstream Fortran.
! Test only; never shipped. Links against WSJT-X 3.0.2 sources (GPLv3),
! fetched by build.sh at a pinned commit.
!
!   msk144_oracle decode <file.wav> <nutc> <ndepth> <bshmsg 0|1> <mycall> <hiscall>
!     Feeds the 12 kHz 16-bit WAV to mskrtd exactly as hspec.f90 does: every
!     3584 samples, the last 7168, tsec = start sample / 12000, skipped when
!     either half is all zero. ntol=200, nrxfreq=1500, btrain=bswl=.false.,
!     pcoeffs zero. Prints "D <k> <mskrtd line>" for every line it returns,
!     where k is the end sample of the block.
!
!   msk144_oracle tones "<message>"
!     Prints "T <msgsent>|<tones as 0/1>" from genmsk_128_90 (144 tones, or
!     40 for an Sh message), the same call msk144code makes.
program msk144_oracle
  implicit none
  external mskrtd, genmsk_128_90, fmtmsg
  character(len=256) :: mode, wavfile, arg
  character(len=12) :: mycall, hiscall
  character(len=80) :: line
  character(len=37) :: msg, msgsent
  character(len=1) :: datadir
  character(len=144) :: tonestr
  integer :: nutc, ndepth, nsh, ntol, nrxfreq, npts, k, i, ichk, itype, iz, nt
  integer*2, allocatable :: id2(:)
  integer*4 :: i4tone(144)
  logical*1 :: bshmsg, btrain, bswl
  real*8 :: pcoeffs(5)
  real :: tsec, tt1, tt2

  call get_command_argument(1, mode)
  if (trim(mode) == 'tones') then
     call get_command_argument(2, arg)
     msg = arg(1:37)
     call fmtmsg(msg, iz)
     ichk = 0
     i4tone = 0
     call genmsk_128_90(msg, ichk, msgsent, i4tone, itype)
     nt = 144
     if (i4tone(41) < 0) nt = 40
     tonestr = ' '
     do i = 1, nt
        write(tonestr(i:i), '(i1)') i4tone(i)
     end do
     write(*, '(a,a,a,a)') 'T ', trim(msgsent), '|', tonestr(1:nt)
     stop
  end if

  if (trim(mode) /= 'decode') then
     write(*, '(a)') 'usage: msk144_oracle decode <wav> <nutc> <ndepth> <bshmsg> <mycall> <hiscall>'
     write(*, '(a)') '       msk144_oracle tones "<message>"'
     stop 2
  end if

  call get_command_argument(2, wavfile)
  call get_command_argument(3, arg); read(arg, *) nutc
  call get_command_argument(4, arg); read(arg, *) ndepth
  call get_command_argument(5, arg); read(arg, *) nsh
  call get_command_argument(6, arg); mycall = arg(1:12)
  call get_command_argument(7, arg); hiscall = arg(1:12)
  if (trim(mycall) == '-') mycall = ' '
  if (trim(hiscall) == '-') hiscall = ' '

  ntol = 200
  nrxfreq = 1500
  bshmsg = nsh /= 0
  btrain = .false.
  bswl = .false.
  pcoeffs = 0.d0
  datadir = '.'

  call readwav(trim(wavfile), id2, npts)

  do k = 7168, npts, 3584
     tsec = (k - 7168) / 12000.0
     tt1 = sum(abs(real(id2(k-7168+1:k-3584))))
     tt2 = sum(abs(real(id2(k-3584+1:k))))
     if (tt1 /= 0.0 .and. tt2 /= 0.0) then
        line = ' '
        call mskrtd(id2(k-7168+1:k), nutc, tsec, ntol, nrxfreq, ndepth, &
             mycall, hiscall, bshmsg, btrain, pcoeffs, bswl, datadir, line)
        if (line(1:1) /= char(0)) then
           i = index(line, char(0))
           if (i == 0) i = len(line) + 1
           write(*, '(a,i0,a,a)') 'D ', k, ' ', line(1:i-1)
        end if
     end if
  end do

contains

  subroutine readwav(fname, d, n)
    character(*), intent(in) :: fname
    integer*2, allocatable, intent(out) :: d(:)
    integer, intent(out) :: n
    character(len=4) :: tag
    integer(4) :: sz
    integer :: u, pos, flen
    open(newunit=u, file=fname, access='stream', form='unformatted', status='old', action='read')
    inquire(unit=u, size=flen)
    pos = 13
    do
       if (pos + 8 > flen) stop 'no data chunk'
       read(u, pos=pos) tag, sz
       if (tag == 'data') exit
       pos = pos + 8 + sz + mod(sz, 2)
    end do
    n = sz / 2
    allocate(d(n))
    read(u, pos=pos+8) d
    close(u)
  end subroutine readwav

end program msk144_oracle
