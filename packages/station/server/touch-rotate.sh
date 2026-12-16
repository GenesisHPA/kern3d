#!/bin/bash
# Turns the touchscreen together with the picture: libinput calibration matrix per output transform.
# Usage: touch-rotate.sh 0|90|180|270   (same value as /opt/kern3d-station/rotate)
case "$1" in
  90)  M="0 -1 1 1 0 0" ;;
  180) M="-1 0 1 0 -1 1" ;;
  270) M="0 1 0 -1 0 1" ;;
  *)   M="1 0 0 0 1 0" ;;
esac
RULE=/etc/udev/rules.d/99-kern3d-touch.rules
NEW="ENV{ID_INPUT_TOUCHSCREEN}==\"1\", ENV{LIBINPUT_CALIBRATION_MATRIX}=\"$M\""
if [ "$(cat $RULE 2>/dev/null)" != "$NEW" ]; then
  echo "$NEW" > $RULE
  udevadm control --reload
  udevadm trigger --subsystem-match=input --action=change
  udevadm settle
fi
